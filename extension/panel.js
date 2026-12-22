// The panel of the toolbar button: the switch, what agents did and what
// was refused (agents.js). All text goes in as text: some of it comes from
// pages.
"use strict";

const tell = (what, more = {}) => browser.runtime.sendMessage({ what, ...more });
const part = (id) => document.getElementById(id);

const VAULT_SAYS = {
  loading: () => "Reading your logins from Bitwarden…",
  ready: ({ count, missed }) =>
    `${count} logins from Bitwarden can be filled in` +
    (missed ? `; rbw did not give ${missed}.` : "."),
  failed: ({ reason }) => `No logins can be filled in: ${reason}.`,
  off: () =>
    "The logins are gone. Switch agents off and on to have them read again.",
};

function make(tag, text, className = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

const timeOf = (at) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function listIn(id, items) {
  part(id).hidden = items.length === 0;
  part(id).querySelector(":scope > ul").replaceChildren(...items);
}

function describeRefused({ site, what, at, times }) {
  const item = make("li", "");
  const allow = make("button", `Allow ${site}`);
  allow.addEventListener("click", async () => {
    await tell("allow", { site });
    show();
  });
  const often = times > 1 ? `, ${times} times` : "";
  item.append(
    make("small", `${timeOf(at)}${often}`),
    make("p", `To ${what}`, "what"),
    allow,
  );
  return item;
}

// What changed something or was stopped. All else shrinks to a line.
const TOLD = new Set(["submit", "press", "login"]);
const isTold = ({ result, effect }) =>
  result === "refused" || (result === "done" && TOLD.has(effect));

function sayEntry({ command, result, effect, element, around, to, said, address }) {
  if (result !== "done") {
    return `${result === "refused" ? "" : "failed: "}${said}`;
  }
  return {
    login: said,
    submit: `sent a form by ${element}${around} to ${to}`,
    press: element ? `pressed ${element}${around}` : said,
    open: `opened ${to}`,
    follow: `followed ${element} to ${to}`,
  }[effect] ?? (said || `${command}: ${address}`);
}

function describeEntry(entry) {
  const item = make("li", "");
  item.append(
    make("small", `${timeOf(entry.at)}  tab ${entry.tabId ?? "?"}  ${entry.site}`),
    make("p", sayEntry(entry), "what"),
  );
  return item;
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// One line for a run of entries that changed nothing, which opens to them.
function describeRun(entries) {
  const done = entries.filter(({ result }) => result === "done");
  const having = (...effects) => done.filter((e) => effects.includes(e.effect));
  const read = done.filter(({ command }) => command === "read");
  const opened = having("open", "follow").length;
  const typed = having("type", "choose").length;
  const pages = new Set(read.map(({ address }) => address)).size;
  const sites = new Set(read.map(({ site }) => site)).size;
  const failed = entries.length - done.length;
  const parts = [
    pages && `read ${count(pages, "page")} on ${count(sites, "site")}`,
    opened && `opened ${opened}`,
    typed && `filled in ${count(typed, "field")}`,
    failed && `${failed} failed`,
  ].filter(Boolean);
  const item = make("li", "");
  const details = make("details", "");
  const list = make("ul", "");
  list.append(...entries.map(describeEntry));
  details.append(make("summary", parts.join(", ") || "looked around"), list);
  item.append(make("small", timeOf(entries[0].at)), details);
  return item;
}

// Entries come latest first, and so do the lines.
function describeLog(entries) {
  const lines = [];
  let run = [];
  const endRun = () => {
    if (run.length > 0) {
      lines.push(describeRun(run));
    }
    run = [];
  };
  for (const entry of entries) {
    if (isTold(entry)) {
      endRun();
      lines.push(describeEntry(entry));
    } else {
      run.push(entry);
    }
  }
  endRun();
  return lines;
}

let access = null;
let isOn = false;

part("switch").addEventListener("click", async () => {
  if (isOn) {
    await tell("switch-off");
  } else {
    // Firefox's prompt closes this panel, so the background is told first
    // and goes on once the access is there. The request has to start before
    // anything is awaited, or Firefox refuses it.
    const told = tell("switching-on");
    const isGranted = await browser.permissions.request(access);
    await told;
    if (isGranted) {
      await tell("switch-on");
    }
  }
  show();
});

function showVault({ isOn, vault }) {
  part("vault").textContent = isOn ? VAULT_SAYS[vault.state](vault) : "";
  if (isOn && vault.state === "loading") {
    // Only this line is written again: what the user is about to click
    // must not move.
    setTimeout(async () => showVault(await tell("state")), 500);
  }
}

async function show() {
  const state = await tell("state");
  ({ access, isOn } = state);
  part("lead").textContent = isOn
    ? "Agents may read and act in all your tabs."
    : (state.stopped ?? "Agents are switched off.");
  part("problem").textContent =
    isOn && state.logProblem
      ? `Agents can do nothing: their record cannot be written (${state.logProblem}).`
      : "";
  part("switch").textContent = isOn ? "Switch off" : "Switch on";
  part("switch").disabled = false;
  showVault(state);
  listIn("refused", state.refused.map(describeRefused));
  listIn("log", describeLog(state.log));
}

part("switch").disabled = true;
show();
