// The page the user gets instead of a site they blocked: hand the job to an agent, or open the
// page for a few minutes after a short wait.
import { EXTENSIONS_PAGE } from "./block";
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
  const { rule } = view;
  // Unblocked meanwhile, or the address was never blocked.
  if (!rule) return void go();
  // Asked for here or in another tab. What the user is typing for an agent stays.
  const pass = !$("#pass").hidden || !need.value.trim() ? view.passes[0] : undefined;
  leaving = !!pass;
  const extensions = rule === EXTENSIONS_PAGE;
  const title = extensions ? "Extensions are locked while sites are blocked" : params.has("agent") ? `An agent is using ${rule}` : `${rule} is blocked`;
  $("#title").textContent = document.title = title;
  const waiting = !!pass && pass.from > Date.now();
  $("#ask").hidden = waiting;
  $("#waiting").hidden = !waiting;
  if (extensions) $("#pass").hidden = false;
  $("#agent").hidden = !$("#pass").hidden;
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
  const pass = view?.passes[0];
  if (!pass || !leaving) return;
  const seconds = Math.ceil((pass.from - Date.now()) / 1000);
  if (seconds > 0) $("#count").textContent = `Opening in ${seconds}`;
  // A tab in the background waits until the user looks at it; by then the time may be up.
  else if (!document.hidden) {
    leaving = false;
    void (pass.until > Date.now() ? go() : send());
  }
}
setInterval(tick, 250);

$("#copy").addEventListener("click", async () => {
  note.classList.toggle("error", !need.value.trim());
  if (!need.value.trim()) {
    note.textContent = "Say what you need first.";
    return need.focus();
  }
  const state: { name?: string } = await chrome.runtime.sendMessage({ kind: "popup-state" });
  const profile = state.name ? ` in my “${state.name}” Chrome profile` : "";
  await navigator.clipboard.writeText(
    `Use Agent Tabs${profile} to open ${url} in a background tab.\n\n${need.value.trim()}\n\nAnswer here in chat. I’ve blocked this site for myself, so don’t show me the tab.`,
  );
  note.textContent = "Copied. Paste it to your agent.";
});

$("#myself").addEventListener("click", () => {
  $("#pass").hidden = false;
  note.textContent = "";
  render();
  $("#open").focus();
});

$("#ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("#pass").hidden) return;
  await send({ action: "pass", request: { url, minutes: Number($<HTMLInputElement>("input[name=minutes]:checked")?.value) } });
});

$("#cancel").addEventListener("click", () => {
  void send({ action: "end", rule: view.rule });
});

// A pass or a change to the list from another tab or the popup.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.blocked) void send();
});
void send();
