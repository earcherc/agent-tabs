// The page the user gets instead of a site they blocked: hand the job to an agent, or open the
// page for a few minutes after a short wait.
import { covers, EXTENSIONS_PAGE, MIN_REASON } from "./block";
import type { BlockView } from "./blocker";

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const params = new URLSearchParams(location.search);
const url = params.get("url") ?? "";
const need = $<HTMLTextAreaElement>("#need");
const note = $("#note");

let view: BlockView;
/** A pass for this page is running or about to: open the site when it starts. */
let leaving = false;

async function send(message: Record<string, unknown> = {}): Promise<boolean> {
  const result: { error: string } | { view: BlockView } = await chrome.runtime.sendMessage({ kind: "blocked", url, ...message });
  note.textContent = "error" in result ? result.error : "";
  note.classList.toggle("error", "error" in result);
  if ("error" in result) return false;
  view = result.view;
  render();
  return true;
}

const go = async () => {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.update(tab.id, { url });
};

function render(): void {
  const { rule, pass } = view;
  // Unblocked meanwhile, or the address was never blocked.
  if (!rule) return void go();
  if (!pass) leaving = false; // ended in the popup
  const extensions = rule === EXTENSIONS_PAGE;
  const title = extensions ? "Extensions are locked while sites are blocked" : params.has("agent") ? `An agent is using ${rule}` : `${rule} is blocked`;
  $("#title").textContent = document.title = title;
  const waiting = leaving && !!pass && pass.from > Date.now();
  $("#ask").hidden = waiting;
  $("#waiting").hidden = !waiting;
  $("#agent").hidden = extensions || !$("#pass").hidden;
  if (extensions) $("#pass").hidden = false;
  $("#scope").hidden = extensions;
  $("#all").textContent = `All of ${rule}`;
  $("#left").textContent = view.minutesLeft ? `${view.minutesLeft} min left today` : "No time left today";
  const choices = view.minuteChoices.filter((m) => m <= view.minutesLeft);
  $<HTMLButtonElement>("#open").disabled = !choices.length;
  if ($("#minutes").childElementCount !== choices.length) {
    $("#minutes").replaceChildren(
      ...choices.map((m, i) => {
        const label = document.createElement("label");
        const radio = Object.assign(document.createElement("input"), { type: "radio", name: "minutes", value: String(m), checked: i === 0 });
        label.append(radio, ` ${m} min`);
        return label;
      }),
    );
  }
  tick();
}

function tick(): void {
  const pass = view?.pass;
  if (!pass) return;
  const seconds = Math.ceil((pass.from - Date.now()) / 1000);
  if (seconds > 0) $("#count").textContent = `Opening in ${seconds}`;
  else if (leaving) {
    leaving = false;
    void go();
  }
}
setInterval(tick, 250);

function hasNeed(): boolean {
  const ok = need.value.trim().length >= MIN_REASON;
  note.classList.toggle("error", !ok);
  note.textContent = ok ? "" : "Say what you need first.";
  if (!ok) need.focus();
  return ok;
}

$("#copy").addEventListener("click", async () => {
  if (!hasNeed()) return;
  const state: { name?: string } = await chrome.runtime.sendMessage({ kind: "popup-state" });
  const profile = state.name ? ` in my “${state.name}” Chrome profile` : "";
  await navigator.clipboard.writeText(
    `Use Agent Tabs${profile} to open ${url} in a background tab.\n\n${need.value.trim()}\n\nAnswer here in chat. I’ve blocked this site for myself, so don’t show me the tab.`,
  );
  note.textContent = "Copied. Paste it to your agent.";
});

$("#myself").addEventListener("click", () => {
  if (!hasNeed()) return;
  $("#pass").hidden = false;
  render();
  $("#open").focus();
});

$("#ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("#pass").hidden || !hasNeed()) return;
  const picked = (name: string) => $<HTMLInputElement>(`input[name=${name}]:checked`)?.value;
  if (!(await send({ action: "pass", request: { url, wholeSite: picked("scope") === "site", minutes: Number(picked("minutes")), reason: need.value } }))) return;
  leaving = true;
  render();
});

$("#cancel").addEventListener("click", () => {
  leaving = false;
  void send({ action: "end" });
});

// A pass or a change to the list from another tab or the popup.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.blocked) void send();
});
void send().then(() => {
  // Opened or reloaded while a pass covers this page.
  leaving ||= !!view?.pass && covers(view.pass, view.rule, url);
  if (leaving) render();
});
