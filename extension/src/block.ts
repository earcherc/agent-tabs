// Sites the user has blocked for themselves but not for their agents. Pure rules (what is
// blocked, what a pass opens, what is left today), so they are unit tested; blocker.ts applies
// them to Chrome's tabs.

const MINUTE = 60_000;
/** Taking a site off the list takes this long, so a weak moment cannot switch the block off. */
export const REMOVE_DELAY_MS = 24 * 60 * MINUTE;
/** A site added by mistake comes off at once during this time. */
export const UNDO_MS = 10 * MINUTE;
/** A pass starts after this pause. */
export const PASS_WAIT_MS = 20_000;
export const PASS_MINUTES = [5, 10, 15];
export const DAILY_MINUTES = 30;
export const MIN_REASON = 8;
/** reddit.com becomes www.reddit.com, x.com becomes x.com/home: a fresh pass follows its page. */
export const SETTLE_MS = 10_000;
/** Blocked along with the first site: this page can switch the extension, and the block, off. */
export const EXTENSIONS_PAGE = "chrome://extensions";
/** Offered in the popup, to block in one go. */
export const COMMON_SITES = [
  ["X", "x.com"],
  ["Instagram", "instagram.com"],
  ["YouTube", "youtube.com"],
  ["TikTok", "tiktok.com"],
  ["Facebook", "facebook.com"],
  ["Reddit", "reddit.com"],
  ["Threads", "threads.com"],
  ["Snapchat", "snapchat.com"],
  ["Pinterest", "pinterest.com"],
  ["Twitch", "twitch.tv"],
  ["Netflix", "netflix.com"],
] as const;

export interface BlockedSite {
  /** "reddit.com" or "youtube.com/shorts": that host and its subdomains, from that path down. */
  rule: string;
  addedAt: number;
  /** The user asked to take it off; it stays blocked until then. */
  removeAt?: number;
}

/** A few minutes on one page, or on everything one rule blocks. */
export interface Pass {
  rule: string;
  /** Only this page. Absent: everything the rule blocks. */
  url?: string;
  /** Where that page sent the user on to; the pass covers both addresses. */
  movedTo?: string;
  reason: string;
  from: number;
  until: number;
}

export interface BlockState {
  sites: BlockedSite[];
  passes: Pass[];
}

export const EMPTY: BlockState = { sites: [], passes: [] };

function parse(url: string): URL | undefined {
  try {
    return new URL(url.replace(/^view-source:/i, ""));
  } catch {
    return undefined;
  }
}

/** What the user typed as a rule, or undefined when it is not a site. */
export function parseRule(input: string): string | undefined {
  const u = parse(`https://${input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}`);
  const host = u?.hostname.replace(/^www\./, "").replace(/\.$/, "");
  if (!u || !host || !(host === "localhost" || /^[^.]+(\.[^.]+)+$/.test(host))) return undefined;
  return host + u.pathname.replace(/\/+$/, "").toLowerCase();
}

function ruleCovers(rule: string, u: URL): boolean {
  const slash = rule.indexOf("/");
  const host = slash < 0 ? rule : rule.slice(0, slash);
  const path = slash < 0 ? "" : rule.slice(slash);
  const at = u.hostname.replace(/\.$/, "");
  if (at !== host && !at.endsWith(`.${host}`)) return false;
  const p = u.pathname.toLowerCase();
  return !path || p === path || p.startsWith(`${path}/`);
}

/** The rule that blocks `url` (passes aside), or undefined. */
export function blockingRule(state: BlockState, url: string, now: number): string | undefined {
  const sites = state.sites.filter((s) => s.removeAt === undefined || s.removeAt > now);
  const u = parse(url);
  if (!u || !sites.length) return undefined;
  if (u.protocol === "chrome:" && u.hostname === "extensions") return EXTENSIONS_PAGE;
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  return sites.find((s) => ruleCovers(s.rule, u))?.rule;
}

/** Same page: same path, and every query value the pass was given for (a video id, say). */
function samePage(pass: string, url: string): boolean {
  const a = parse(pass);
  const b = parse(url);
  const host = (u: URL) => u.host.replace(/^www\./, "");
  if (!a || !b || host(a) !== host(b) || a.pathname.replace(/\/+$/, "") !== b.pathname.replace(/\/+$/, "")) return false;
  let same = true;
  a.searchParams.forEach((v, k) => (same &&= b.searchParams.get(k) === v));
  return same;
}

function covers(p: Pass, rule: string | undefined, url: string): boolean {
  return p.rule === rule && (!p.url || samePage(p.url, url) || (!!p.movedTo && samePage(p.movedTo, url)));
}

export function activePass(state: BlockState, url: string, now: number): Pass | undefined {
  const rule = blockingRule(state, url, now);
  return state.passes.find((p) => covers(p, rule, url) && p.from <= now && now < p.until);
}

/** The pass the user has, or is waiting for, for `url`. */
export function passFor(state: BlockState, url: string, now: number): Pass | undefined {
  const rule = blockingRule(state, url, now);
  return state.passes.find((p) => covers(p, rule, url) && now < p.until);
}

/** The rule keeping the user from `url` right now, or undefined when they may see it. */
export function blockedFor(state: BlockState, url: string, now: number): string | undefined {
  const rule = blockingRule(state, url, now);
  return rule && !activePass(state, url, now) ? rule : undefined;
}

function startOfDay(now: number): number {
  return new Date(now).setHours(0, 0, 0, 0);
}

/** Whole minutes of passes left today. */
export function minutesLeft(state: BlockState, now: number): number {
  const day = startOfDay(now);
  const used = state.passes.reduce((sum, p) => sum + Math.max(0, p.until - Math.max(p.from, day)), 0);
  return Math.max(0, Math.floor((DAILY_MINUTES * MINUTE - used) / MINUTE));
}

// ---- Changes: each returns the next state -------------------------------------------------

/** Drop what no longer matters: sites whose delay is over, and passes from before today. */
export function tidy(state: BlockState, now: number): BlockState {
  return {
    sites: state.sites.filter((s) => s.removeAt === undefined || s.removeAt > now),
    passes: state.passes.filter((p) => p.until > startOfDay(now)),
  };
}

export function addSite(state: BlockState, rule: string, now: number): BlockState {
  const known = state.sites.find((s) => s.rule === rule);
  if (!known) return { ...state, sites: [...state.sites, { rule, addedAt: now }] };
  return keepSite(state, rule);
}

export function canUndo(site: BlockedSite, now: number): boolean {
  return now >= site.addedAt && now - site.addedAt < UNDO_MS;
}

export function removeSite(state: BlockState, rule: string, now: number): BlockState {
  return {
    ...state,
    sites: state.sites.flatMap((s) => {
      if (s.rule !== rule) return [s];
      return canUndo(s, now) ? [] : [{ ...s, removeAt: s.removeAt ?? now + REMOVE_DELAY_MS }];
    }),
  };
}

export function keepSite(state: BlockState, rule: string): BlockState {
  return { ...state, sites: state.sites.map((s) => (s.rule === rule ? { rule: s.rule, addedAt: s.addedAt } : s)) };
}

export interface PassRequest {
  url: string;
  wholeSite: boolean;
  minutes: number;
  reason: string;
}

/** A new pass, or why there is none. */
export function requestPass(state: BlockState, req: PassRequest, now: number): { state: BlockState; pass: Pass } | { error: string } {
  const rule = blockingRule(state, req.url, now);
  if (!rule) return { error: "This page isn’t blocked." };
  const reason = req.reason.trim().slice(0, 200);
  if (reason.length < MIN_REASON) return { error: "Say what you need first." };
  if (!PASS_MINUTES.includes(req.minutes)) return { error: "Pick how long you need." };
  if (req.minutes > minutesLeft(state, now)) return { error: `You have ${minutesLeft(state, now)} minutes left today.` };
  const from = now + PASS_WAIT_MS;
  const whole = req.wholeSite || rule === EXTENSIONS_PAGE;
  const pass: Pass = { rule, ...(whole ? {} : { url: req.url }), reason, from, until: from + req.minutes * MINUTE };
  return { state: { ...state, passes: [...state.passes, pass] }, pass };
}

/** A page pass so fresh that its page may still be sending the user on to `url`. */
export function settlingPass(state: BlockState, url: string, now: number): Pass | undefined {
  const rule = blockingRule(state, url, now);
  return state.passes.find((p) => p.rule === rule && p.url && !p.movedTo && p.from <= now && now < p.until && now - p.from <= SETTLE_MS);
}

/**
 * The page a pass just opened sent the user on, from `from` to `to`: the pass covers that too, once,
 * within what its rule blocks. Undefined when there is no such pass.
 */
export function followPass(state: BlockState, from: string, to: string, now: number): BlockState | undefined {
  const pass = settlingPass(state, to, now);
  if (!pass?.url || !samePage(pass.url, from)) return undefined;
  return { ...state, passes: state.passes.map((p) => (p === pass ? { ...p, movedTo: to } : p)) };
}

/** End the pass for `url`, or every one. Only the minutes used count towards today. */
export function endPasses(state: BlockState, now: number, url?: string): BlockState {
  const only = url === undefined ? undefined : passFor(state, url, now);
  if (url !== undefined && !only) return state;
  return {
    ...state,
    passes: state.passes.flatMap((p) => (p.until <= now || (only && p !== only) ? [p] : p.from >= now ? [] : [{ ...p, until: now }])),
  };
}
