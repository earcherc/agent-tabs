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
const pass = (state: BlockState, url: string, minutes = 5, now = NOON) => {
  const r = requestPass(state, { url, minutes }, now);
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

  it("opens the whole site it was asked for on, after the wait and until the time is up", () => {
    const state = pass(blocking("x.com"), thread);
    for (const url of [thread, "https://x.com/", "https://www.x.com/sam/status/1", "https://mobile.x.com/home"]) {
      expect(blockedFor(state, url, start - 1)).toBe("x.com");
      expect(blockedFor(state, url, start)).toBeUndefined();
      expect(blockedFor(state, url, start + 5 * MIN)).toBe("x.com");
    }
  });

  it("opens no other site", () => {
    const state = pass(blocking("x.com", "reddit.com"), thread);
    expect(blockedFor(state, "https://reddit.com/", start)).toBe("reddit.com");
    expect(blockedFor(state, "chrome://extensions", start)).toBeTruthy();
  });

  it.each([[["youtube.com/shorts", "youtube.com"]], [["youtube.com", "youtube.com/shorts"]]])("opens all of a site also listed in part: %j", (rules) => {
    const state = pass(blocking(...rules), "https://youtube.com/shorts/1");
    expect(blockedFor(state, "https://youtube.com/watch?v=1", start)).toBeUndefined();
    expect(blockedFor(state, "https://youtube.com/shorts/2", start)).toBeUndefined();
  });

  it("is one pass when asked for twice", () => {
    const state = pass(blocking("x.com"), thread, 15);
    expect(pass(state, "https://x.com/home", 15, NOON + MIN)).toBe(state);
  });

  it("stops at the daily limit and starts again the next day", () => {
    let state = pass(blocking("x.com"), thread, 15);
    state = pass(state, thread, 10, NOON + HOUR);
    expect(minutesLeft(state, NOON + 2 * HOUR)).toBe(5);
    expect(requestPass(state, { url: thread, minutes: 10 }, NOON + 2 * HOUR)).toHaveProperty("error");
    expect(minutesLeft(state, NOON + 24 * HOUR)).toBe(DAILY_MINUTES);
  });

  it("only counts the minutes used when it ends early", () => {
    const state = pass(blocking("x.com"), thread, 15);
    expect(minutesLeft(endPasses(state, start + 4 * MIN), start + 5 * MIN)).toBe(DAILY_MINUTES - 4);
    expect(endPasses(state, NOON + 1).passes).toEqual([]);
  });

  it("ends one site's pass and leaves the other's", () => {
    let state = pass(blocking("x.com", "reddit.com"), thread, 15);
    state = pass(state, "https://reddit.com/", 5);
    state = endPasses(state, start + 1, "https://reddit.com/r/all");
    expect(passFor(state, "https://reddit.com/", start + 1)).toBeUndefined();
    expect(blockedFor(state, thread, start + 1)).toBeUndefined();
  });

  it.each([
    ["a length not on offer", { minutes: 120 }],
    ["a fraction of a minute", { minutes: -5 }],
    ["a page that is not blocked", { url: "https://netflix.com/" }],
  ])("refuses %s", (_why, change) => {
    expect(requestPass(blocking("x.com"), { url: thread, minutes: 5, ...change }, NOON)).toHaveProperty("error");
  });
});
