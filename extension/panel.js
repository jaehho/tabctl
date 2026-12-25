// The panel of the toolbar button: the switch, and what agents did
// (agents.js). All text goes in as text: some of it comes from pages.
"use strict";

const tell = (what) => browser.runtime.sendMessage({ what });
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

// What changed something. All else shrinks to a line.
const TOLD = new Set(["submit", "press", "login", "upload"]);
const isTold = ({ result, effect }) =>
  result === "unclear" || (result === "done" && TOLD.has(effect));

function sayEntry(entry) {
  const { command, result, effect, element, key, around, to, said, address } = entry;
  const names = (entry.files ?? []).map((path) => path.split("/").at(-1)).join(", ");
  if (result === "failed") {
    return `failed: ${said}`;
  }
  const done = {
    login: result === "done" ? said : `logged in`,
    submit: `sent a form by ${element}${around} to ${to}`,
    press: element ? `pressed ${key ? `${key} in ` : ""}${element}${around}` : said,
    upload: `gave ${names} to ${element}${around}`,
    open: `opened ${to}`,
    follow: `followed ${element} to ${to}`,
  }[effect];
  return result === "unclear"
    ? `perhaps ${done ?? `${command} ${element ?? ""}`}: the page did not say`
    : (done ?? (said || `${command}: ${address}`));
}

function describeEntry(entry) {
  const item = make("li", "");
  item.append(
    make("small", `${timeOf(entry.at)}  ${entry.site}`),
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
      ? `What agents do is not written to disk: ${state.logProblem}.`
      : state.missed > 0
        ? `Entries that could not be written to disk: ${state.missed}.`
        : "";
  part("switch").textContent = isOn ? "Switch off" : "Switch on";
  part("switch").disabled = false;
  showVault(state);
  part("log").hidden = state.log.length === 0;
  part("log").querySelector(":scope > ul").replaceChildren(...describeLog(state.log));
}

part("switch").disabled = true;
show();
