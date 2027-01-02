// Which addresses are kept from the user, what a pass opens, and that the list cannot be
// switched off in a weak moment.
import { describe, expect, it } from "vitest";
import {
  addSite,
  blockedFor,
  COMMON_SITES,
  DAILY_MINUTES,
  EMPTY,
  endPasses,
  followPass,
  keepSite,
  minutesLeft,
  parseRule,
  passFor,
  PASS_WAIT_MS,
  removeSite,
  requestPass,
  tidy,
  type BlockState,
} from "../../extension/src/block";

const NOON = new Date(2027, 0, 2, 12).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const blocking = (...rules: string[]) => rules.reduce((s, r) => addSite(s, r, NOON), EMPTY);
const pass = (state: BlockState, url: string, minutes = 5, wholeSite = false, now = NOON) => {
  const r = requestPass(state, { url, minutes, wholeSite, reason: "reply to Sam" }, now);
  if ("error" in r) throw new Error(r.error);
  return r.state;
};

describe("parseRule", () => {
  it.each([
    ["reddit.com", "reddit.com"],
    [" https://www.Reddit.com/ ", "reddit.com"],
    ["youtube.com/Shorts/", "youtube.com/shorts"],
    ["news.ycombinator.com/news?p=2", "news.ycombinator.com/news"],
    ["localhost:3000", "localhost"],
  ])("%s -> %s", (typed, rule) => expect(parseRule(typed)).toBe(rule));

  it.each(COMMON_SITES)("keeps the common site %s as it is", (_, rule) => expect(parseRule(rule)).toBe(rule));

  it.each(["", "reddit", "com", "not a site", "http://"])("refuses %j", (typed) => expect(parseRule(typed)).toBeUndefined());
});

describe("blockedFor", () => {
  const state = blocking("x.com", "youtube.com/shorts");

  it.each([
    "https://x.com/home",
    "http://x.com",
    "https://mobile.x.com/",
    "https://x.com./home",
    "https://x.com:8443/",
    "view-source:https://x.com/home",
    "https://www.youtube.com/shorts/abc",
    "https://youtube.com/SHORTS",
    "chrome://extensions/?id=abc",
  ])("blocks %s", (url) => expect(blockedFor(state, url, NOON)).toBeTruthy());

  it.each([
    "https://netflix.com/",
    "https://notx.com/",
    "https://x.com.example.org/",
    "https://example.org/?next=https://x.com/",
    "https://www.youtube.com/watch?v=1",
    "https://www.youtube.com/shortsighted",
    "chrome://settings/",
    "about:blank",
    "",
  ])("leaves %j alone", (url) => expect(blockedFor(state, url, NOON)).toBeUndefined());

  it("locks the extensions page only while something is blocked", () => {
    expect(blockedFor(EMPTY, "chrome://extensions/", NOON)).toBeUndefined();
  });
});

describe("taking a site off the list", () => {
  it("is immediate for a fresh mistake", () => {
    expect(removeSite(blocking("x.com"), "x.com", NOON + 9 * MIN).sites).toEqual([]);
  });

  it("takes 24 hours after that, and asking again does not change when", () => {
    let state = removeSite(blocking("x.com"), "x.com", NOON + HOUR);
    state = removeSite(state, "x.com", NOON + 5 * HOUR);
    expect(blockedFor(state, "https://x.com/", NOON + 25 * HOUR - 1)).toBe("x.com");
    expect(blockedFor(state, "https://x.com/", NOON + 25 * HOUR)).toBeUndefined();
    expect(tidy(state, NOON + 25 * HOUR).sites).toEqual([]);
  });

  it("can be called off, by keeping it or blocking it again", () => {
    const leaving = removeSite(blocking("x.com"), "x.com", NOON + HOUR);
    for (const state of [keepSite(leaving, "x.com"), addSite(leaving, "x.com", NOON + 2 * HOUR)]) {
      expect(blockedFor(state, "https://x.com/", NOON + 48 * HOUR)).toBe("x.com");
      // Blocking it again is no way to a fresh undo.
      expect(removeSite(state, "x.com", NOON + 2 * HOUR).sites).toHaveLength(1);
    }
  });

  it("is not immediate when the clock was set back", () => {
    expect(removeSite(blocking("x.com"), "x.com", NOON - HOUR).sites).toHaveLength(1);
  });
});

describe("passes", () => {
  const thread = "https://x.com/messages/12?tab=all";
  const start = NOON + PASS_WAIT_MS;

  it("opens that page only, after the wait and until the time is up", () => {
    const state = pass(blocking("x.com"), thread);
    expect(blockedFor(state, thread, start - 1)).toBe("x.com");
    expect(blockedFor(state, thread, start)).toBeUndefined();
    expect(blockedFor(state, "https://x.com/messages/12/?utm=1&tab=all#last", start)).toBeUndefined();
    expect(blockedFor(state, "https://x.com/messages/12?tab=other", start)).toBe("x.com");
    expect(blockedFor(state, "https://x.com/home", start)).toBe("x.com");
    expect(blockedFor(state, thread, start + 5 * MIN)).toBe("x.com");
  });

  it("can open the whole site, but not another one", () => {
    const state = pass(blocking("x.com", "reddit.com"), thread, 5, true);
    expect(blockedFor(state, "https://x.com/home", start)).toBeUndefined();
    expect(blockedFor(state, "https://reddit.com/", start)).toBe("reddit.com");
    expect(blockedFor(state, "chrome://extensions", start)).toBeTruthy();
  });

  it("stops at the daily limit and starts again the next day", () => {
    let state = pass(blocking("x.com"), thread, 15);
    state = pass(state, thread, 10, false, NOON + HOUR);
    expect(minutesLeft(state, NOON + 2 * HOUR)).toBe(5);
    expect(requestPass(state, { url: thread, minutes: 10, wholeSite: false, reason: "reply to Sam" }, NOON + 2 * HOUR)).toHaveProperty("error");
    expect(minutesLeft(state, NOON + 24 * HOUR)).toBe(DAILY_MINUTES);
  });

  it("only counts the minutes used when it ends early", () => {
    const state = pass(blocking("x.com"), thread, 15);
    expect(minutesLeft(endPasses(state, start + 4 * MIN), start + 5 * MIN)).toBe(DAILY_MINUTES - 4);
    expect(endPasses(state, NOON + 1).passes).toEqual([]);
  });

  it("covers the page with or without www", () => {
    expect(blockedFor(pass(blocking("x.com"), "https://x.com/"), "https://www.x.com/", start)).toBeUndefined();
  });

  it("follows its page when that moves on while opening, and stays there", () => {
    const state = pass(blocking("x.com", "reddit.com"), "https://x.com/");
    const moved = followPass(state, "https://x.com/", "https://x.com/home", start + 2_000)!;
    expect(blockedFor(moved, "https://x.com/home", start + 2_000)).toBeUndefined();
    expect(blockedFor(moved, "https://x.com/", start + 60_000), "going back to it").toBeUndefined();
    expect(followPass(moved, "https://x.com/home", "https://x.com/explore", start + 3_000), "one step only").toBeUndefined();
    expect(followPass(state, "https://x.com/", "https://x.com/home", start + 20_000), "later it is the user clicking on").toBeUndefined();
    expect(followPass(state, "https://x.com/", "https://reddit.com/", start), "not to another site").toBeUndefined();
    expect(followPass(state, "https://x.com/other", "https://x.com/home", start), "only from its own page").toBeUndefined();
  });

  it("keeps two passes apart", () => {
    let state = pass(blocking("x.com"), thread, 15);
    state = pass(state, "https://x.com/home", 5, false, NOON + MIN);
    expect(passFor(state, "https://x.com/home", NOON + MIN)?.until).toBe(start + 6 * MIN);
    state = endPasses(state, NOON + MIN + 1, "https://x.com/home");
    expect(passFor(state, "https://x.com/home", NOON + MIN + 1)).toBeUndefined();
    expect(blockedFor(state, thread, NOON + 2 * MIN)).toBeUndefined();
  });

  it.each([
    ["no reason", { reason: " hm " }],
    ["a length not on offer", { minutes: 120 }],
    ["a fraction of a minute", { minutes: -5 }],
    ["a page that is not blocked", { url: "https://netflix.com/" }],
  ])("refuses %s", (_why, change) => {
    expect(requestPass(blocking("x.com"), { url: thread, minutes: 5, wholeSite: false, reason: "reply to Sam", ...change }, NOON)).toHaveProperty("error");
  });
});
