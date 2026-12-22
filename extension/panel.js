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
  part(id).querySelector("ul").replaceChildren(...items);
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

function describeDone({ at, title, site, what }) {
  const item = make("li", "");
  item.append(
    make("small", `${timeOf(at)}  ${site}  ${title}`),
    make("p", what, "what"),
  );
  return item;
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
    : "Agents are switched off.";
  part("switch").textContent = isOn ? "Switch off" : "Switch on";
  part("switch").disabled = false;
  showVault(state);
  listIn("refused", state.refused.map(describeRefused));
  listIn("log", state.log.map(describeDone));
}

part("switch").disabled = true;
show();
