// Applies block.ts to Chrome. A blocked site opens for an agent, in its own tab and only while
// the user cannot see that tab. Everywhere else the user gets the block page instead.

import {
  addSite,
  blockedFor,
  blockingRule,
  canUndo,
  EMPTY,
  endPasses,
  keepSite,
  minutesLeft,
  parseRule,
  PASS_MINUTES,
  removeSite,
  requestPass,
  tidy,
  type BlockState,
  type PassRequest,
} from "./block";
import { createKeyedQueue, createQueue } from "./serial";
import { ActionError, retryWhileDragging, sessionForTab } from "./sessions";

const KEY = "blocked";
const PASS_ALARM = "blocked-pass";
const PAGE = chrome.runtime.getURL("blocked.html");

/** What the block page and the popup show. */
export interface BlockView {
  sites: Array<{ rule: string; removeAt?: number; canUndo: boolean }>;
  /** The running or waiting pass that ends last. */
  pass?: { rule: string; url?: string; reason: string; from: number; until: number };
  minutesLeft: number;
  minuteChoices: number[];
  /** Only when asked about a page: the rule that blocks it. */
  rule?: string;
}

interface Host {
  /** Make the tab an agent's when an agent's page opened it. */
  adopt(tab: chrome.tabs.Tab): Promise<void>;
  /** The tab that was in front before this one, and whether this one opened by itself. */
  before(tab: chrome.tabs.Tab): { tabId?: number; jumped: boolean };
}
let host: Host;

// ---- State ---------------------------------------------------------------------------------

let cached: Promise<BlockState> | undefined;
function blockState(): Promise<BlockState> {
  return (cached ??= chrome.storage.local.get(KEY).then((v) => (v[KEY] as BlockState | undefined) ?? EMPTY));
}

const changes = createQueue();
function change(next: (state: BlockState, now: number) => BlockState): Promise<void> {
  return changes(async () => {
    const now = Date.now();
    const state = next(tidy(await blockState(), now), now);
    await chrome.storage.local.set({ [KEY]: state });
    cached = Promise.resolve(state);
  });
}

async function onStateChanged(): Promise<void> {
  const now = Date.now();
  const ends = (await blockState()).passes.map((p) => p.until).filter((t) => t > now);
  if (ends.length) await chrome.alarms.create(PASS_ALARM, { when: Math.min(...ends) });
  else await chrome.alarms.clear(PASS_ALARM);
  await enforceEverywhere();
}

/** The rule keeping the user from `url` right now, if any. */
export async function userBlockedFrom(url: string): Promise<string | undefined> {
  return blockedFor(await blockState(), url, Date.now());
}

/** Throws when this would show the user a site they blocked for themselves. */
export async function assertUserMaySee(url: string): Promise<void> {
  const rule = await userBlockedFrom(url);
  if (!rule) return;
  throw new ActionError(
    `The user blocked ${rule} for themselves. You may use it in your background tab, but not show it to them, hand it over or focus it. ` +
      `Do the work yourself and answer in chat. If only they can do this step, tell them what it is: they can open the site for a few minutes themselves.`,
    "blocked_for_user",
  );
}

// ---- Enforcement ---------------------------------------------------------------------------

const blockPage = (url: string, agent = false) => `${PAGE}?${agent ? "agent&" : ""}url=${encodeURIComponent(url)}`;

const getTab = (tabId: number) => chrome.tabs.get(tabId).catch(() => undefined);

/** In front in its window, or next to the tab that is (Split View). */
async function inView(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.active) return true;
  const split = tab.splitViewId;
  if (split === undefined || split === -1) return false;
  const [front] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  return front?.splitViewId === split;
}

/** The blocked address in this tab: where it is, or where it is going. */
async function blockedUrlOf(tab: chrome.tabs.Tab): Promise<string | undefined> {
  for (const url of [tab.pendingUrl, tab.url]) if (url && (await userBlockedFrom(url))) return url;
  return undefined;
}

const perWindow = createKeyedQueue();

/** The user has an agent's blocked page in front of them: put something else there. */
async function cover(tabId: number, windowId: number): Promise<void> {
  await perWindow(String(windowId), async () => {
    const tab = await getTab(tabId);
    const url = tab && (await blockedUrlOf(tab));
    if (!tab || !url || !(await inView(tab))) return;

    const others = (await chrome.tabs.query({ windowId: tab.windowId })).filter((t) => t.id !== tabId);
    const { tabId: before, jumped } = host.before(tab);
    const beforeIsOpen = others.some((t) => t.id === before);
    // The user did not pick this tab: its page opened it in front, or they closed the one before
    // it. Show them one of their own. If they did pick it, the block page says why not.
    let back: chrome.tabs.Tab | undefined;
    if (before !== undefined && before !== tabId && (jumped || !beforeIsOpen)) {
      for (const t of others.sort((a, b) => Number(b.id === before) - Number(a.id === before) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))) {
        if (await blockedUrlOf(t)) continue;
        back = t;
        break;
      }
    }
    if (back) await retryWhileDragging(() => chrome.tabs.update(back.id!, { active: true }));
    else {
      const open = others.find((t) => t.url?.startsWith(`${PAGE}?agent&`));
      if (open) await retryWhileDragging(() => chrome.tabs.update(open.id!, { url: blockPage(url, true), active: true }));
      else await retryWhileDragging(() => chrome.tabs.create({ windowId: tab.windowId, url: blockPage(url, true), active: true }));
    }

    const after = await getTab(tabId);
    if (after && after.splitViewId !== undefined && after.splitViewId !== -1) await chrome.tabs.unsplit?.(after.splitViewId).catch(() => {});
    // Still there (Chrome before 155 cannot undo a Split View): the agent loses its page.
    const still = await getTab(tabId);
    if (still && (await inView(still)) && (await blockedUrlOf(still))) await chrome.tabs.update(tabId, { url: blockPage(url) });
  });
}

/**
 * Check one tab. `url` is where a starting navigation goes; without it, where the tab is.
 */
async function enforce(tabId: number, url?: string): Promise<void> {
  if (!(await blockState()).sites.length) return;
  let tab = await getTab(tabId);
  if (!tab) return;
  const blocked = url !== undefined ? ((await userBlockedFrom(url)) ? url : undefined) : await blockedUrlOf(tab);
  if (!blocked || tab.pendingUrl?.startsWith(PAGE)) return;
  if (!(await sessionForTab(tabId))) await host.adopt(tab);
  if (await sessionForTab(tabId)) {
    tab = await getTab(tabId);
    if (tab && (await inView(tab))) await cover(tabId, tab.windowId);
    return;
  }
  await retryWhileDragging(() => chrome.tabs.update(tabId, { url: blockPage(blocked) })).catch(() => {});
}

export async function enforceEverywhere(): Promise<void> {
  if (!(await blockState()).sites.length) return;
  await Promise.all((await chrome.tabs.query({})).map((t) => enforce(t.id!).catch(() => {})));
}

// ---- The block page and the popup ----------------------------------------------------------

async function view(url?: string): Promise<BlockView> {
  const now = Date.now();
  const state = tidy(await blockState(), now);
  const pass = state.passes.filter((p) => p.until > now).sort((a, b) => b.until - a.until)[0];
  return {
    sites: state.sites.map((s) => ({ rule: s.rule, removeAt: s.removeAt, canUndo: canUndo(s, now) })),
    pass,
    minutesLeft: minutesLeft(state, now),
    minuteChoices: PASS_MINUTES,
    rule: url === undefined ? undefined : blockingRule(state, url, now),
  };
}

/** The extension's own pages only: a web page must not be able to give itself a pass. */
async function onPageMessage(message: any): Promise<{ error: string } | { view: BlockView }> {
  let error: string | undefined;
  switch (message.action) {
    case "add": {
      const typed = String(message.sites).split(/[\s,]+/).filter(Boolean);
      const rules = typed.map(parseRule);
      const wrong = typed.find((_, i) => !rules[i]);
      if (!typed.length || wrong) error = `“${wrong ?? ""}” isn’t a site. Try reddit.com.`;
      else await change((state, now) => rules.reduce((s, rule) => addSite(s, rule!, now), state));
      break;
    }
    case "remove":
      await change((state, now) => removeSite(state, String(message.rule), now));
      break;
    case "keep":
      await change((state) => keepSite(state, String(message.rule)));
      break;
    case "pass":
      await change((state, now) => {
        const result = requestPass(state, message.request as PassRequest, now);
        if ("error" in result) error = result.error;
        return "error" in result ? state : result.state;
      });
      break;
    case "end":
      await change((state, now) => endPasses(state, now));
      break;
  }
  return error ? { error } : { view: await view(message.url) };
}

// ---- Wiring --------------------------------------------------------------------------------

export function startBlocker(h: Host): void {
  host = h;
  const check = (tabId: number, url?: string) => void enforce(tabId, url).catch((err) => console.warn("block", err));

  chrome.webNavigation.onBeforeNavigate.addListener((d) => {
    // A prerendered page is not shown yet; tabs.onUpdated reports it when it is.
    if (d.frameId === 0 && d.documentLifecycle !== "prerender") check(d.tabId, d.url);
  });
  // Also catches pages that change their address without loading (youtube.com to a Short).
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.url !== undefined || info.splitViewId !== undefined) check(tabId);
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => check(tabId));
  chrome.tabs.onAttached.addListener((tabId) => check(tabId));
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === PASS_ALARM) void onStateChanged();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== "local" || !c[KEY]) return;
    cached = Promise.resolve((c[KEY].newValue as BlockState | undefined) ?? EMPTY);
    void onStateChanged();
  });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.kind !== "blocked" || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
    onPageMessage(message).then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
    return true;
  });
  void onStateChanged();
}
