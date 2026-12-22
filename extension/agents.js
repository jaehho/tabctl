// What `tabctl page` may do, in which tabs, and since when. Agents are
// switched on and off by the user alone, in the panel of the toolbar
// button (panel.js): no message from the command line does it, and none
// may, since the agent is the one who sends them.
"use strict";

// Asked for together when the user first switches agents on. The history
// only tells which sites the user has been to.
const ACCESS = {
  origins: ["http://*/*", "https://*/*"],
  permissions: ["history"],
  data_collection: ["websiteContent"],
};

// Below the host's REPLY_TIMEOUT_S (4 s, src/tabctl/host.py), so a page
// that does not answer is reported as such.
const PAGE_TIMEOUT_MS = 3000;
const VAULT_TIMEOUT_MS = 1000;
// Longer than an action watches the page for a change (page.js, NOTICE_MS).
const LEAVE_GRACE_MS = 1000;
// How long a click on "Switch on" waits for the one in Firefox's prompt.
const SWITCH_MS = 60000;
// How long the button shows that an agent has just acted.
const ACTING_MS = 1500;
const LOG_LENGTH = 100;

let isOn = false;
let switchedAt = 0;

// The tabs agents have worked in since they were switched on, by tab id: {
//   nextRef: the number of the next element reference; it only grows, so
//     a reference from an earlier page never names an element of a later one,
//   seen: the fingerprint of the page as last read,
//   acting: whether an action is running,
//   hasActed: whether an agent has done more there than read, so that where
//     the tab goes next may be the agent's doing }
const worked = new Map();

// What agents did, oldest first: {at, tabId, title, site, what}.
const log = [];
// What was refused, by site: {site, what, at, times}.
const refused = new Map();

// The addresses of links on pages that agents have read, and what they
// wrote themselves: the text they typed and the addresses they went to.
const offered = new Set();
const written = [];
const OFFERED_LENGTH = 50000;
const WRITTEN_LENGTH = 1000;

// The logins that the host holds (src/tabctl/vault.py): {state, reason}.
let vault = { state: "off" };

// --- The switch ---

async function switchOn() {
  if (isOn || !(await browser.permissions.contains(ACCESS))) {
    return;
  }
  switchedAt = 0;
  isOn = true;
  vault = { state: "loading" };
  tellHost({ event: "agents", on: true });
  showState();
}

function switchOff() {
  isOn = false;
  switchedAt = 0;
  worked.clear();
  offered.clear();
  written.length = 0;
  vault = { state: "off" };
  tellHost({ event: "agents", on: false });
  showState();
}

// Firefox's prompt closes the panel, so what a click there began is
// finished here.
browser.permissions.onAdded.addListener(() => {
  if (Date.now() - switchedAt < SWITCH_MS) {
    switchOn();
  }
});
browser.permissions.onRemoved.addListener(async () => {
  if (isOn && !(await browser.permissions.contains(ACCESS))) {
    switchOff();
  }
});

let actingUntil = 0;

function showState() {
  const isActing = Date.now() < actingUntil;
  const last = log.at(-1);
  for (const set of [
    browser.action.setBadgeText({ text: isOn ? (isActing ? "···" : "on") : "" }),
    browser.action.setBadgeBackgroundColor({
      color: isActing ? "#e66000" : "#c50042",
    }),
    browser.action.setTitle({
      title: !isOn
        ? "Agents are switched off"
        : isActing && last
          ? `An agent is at work in "${last.title}"`
          : "Agents may work in all tabs: click to see what they did or to " +
            "switch them off",
    }),
  ]) {
    set?.catch(() => {});
  }
}

function noteActing(tab, what) {
  const before = log.at(-1);
  // Reading a page again and again is one entry.
  if (before?.what !== what || before.tabId !== tab.id || before.url !== tab.url) {
    log.push({
      at: Date.now(),
      tabId: tab.id,
      title: tab.title ?? "",
      url: tab.url,
      site: siteOf(tab.url),
      what,
    });
    log.splice(0, log.length - LOG_LENGTH);
  }
  actingUntil = Date.now() + ACTING_MS;
  showState();
  setTimeout(showState, ACTING_MS + 100);
}

// Pages cannot send messages here, but the extension's own script in a
// page can, and only the panel speaks for the user.
browser.runtime.onMessage.addListener((message, sender) => {
  const panel = browser.runtime.getURL("panel.html");
  if (sender.tab || !sender.url?.startsWith(panel)) {
    return undefined;
  }
  const answers = {
    state: async () => ({
      isOn,
      vault,
      access: ACCESS,
      log: log.toReversed(),
      refused: [...refused.values()].toReversed(),
    }),
    "switching-on": async () => {
      switchedAt = Date.now();
    },
    "switch-on": switchOn,
    "switch-off": async () => switchOff(),
    allow: () => allowSite(message.site),
  };
  return Object.hasOwn(answers, message.what)
    ? answers[message.what]()
    : undefined;
});

// --- Sites the user has not used ---

// Agents' visits are recorded a moment after they start.
const VISIT_SLACK_MS = 5000;
const VISITS_LIMIT = 10000;

// By site: {agentAt: when an agent first went there, allowed: whether the
// user has allowed it}. A site that no agent has gone to is not here.
let sites = null;

function readSites() {
  sites ??= browser.storage.local
    .get("sites")
    .then((stored) => new Map(stored.sites ?? []));
  return sites;
}

async function saveSites() {
  await browser.storage.local.set({ sites: [...(await readSites())] });
}

// The http or https address's origin, else null.
function originOf(url) {
  const parsed = URL.parse(url);
  return /^https?:$/.test(parsed?.protocol) ? parsed.origin : null;
}

// What a site is known by: the domain someone has registered, or the host
// where there is none.
function siteOf(url) {
  const host = URL.parse(url)?.hostname ?? "";
  return browser.publicSuffix?.getDomain(host) ?? host;
}

// Records that an agent goes to url, before the visit is in the history.
async function noteVisit(url) {
  const known = await readSites();
  const site = siteOf(url);
  if (originOf(url) !== null && !known.has(site)) {
    known.set(site, { agentAt: Date.now() - VISIT_SLACK_MS, allowed: false });
    await saveSites();
  }
}

async function allowSite(site) {
  const known = await readSites();
  known.set(site, { agentAt: Date.now(), ...known.get(site), allowed: true });
  refused.delete(site);
  await saveSites();
}

// Whether the user has used this site before an agent went there, or has
// allowed it.
async function isFamiliar(url) {
  const site = siteOf(url);
  const { agentAt = Date.now(), allowed = false } =
    (await readSites()).get(site) ?? {};
  if (allowed) {
    return true;
  }
  const visits = await browser.history?.search({
    text: site,
    startTime: 0,
    endTime: agentAt,
    maxResults: VISITS_LIMIT,
  });
  // A page without a title was only passed through, as the address of an
  // advertisement is.
  return (visits ?? []).some((v) => v.title && siteOf(v.url) === site);
}

// When the user clears the history, what is kept here of it goes too.
function forgetSites({ allHistory }) {
  if (allHistory) {
    readSites().then((known) => {
      for (const [site, { allowed }] of known) {
        if (!allowed) {
          known.delete(site);
        }
      }
      saveSites();
    });
  }
}
function listenToHistory() {
  if (browser.history && !browser.history.onVisitRemoved.hasListener(forgetSites)) {
    browser.history.onVisitRemoved.addListener(forgetSites);
  }
}
listenToHistory();
browser.permissions.onAdded.addListener(listenToHistory);

function decode(text) {
  try {
    return decodeURIComponent(text.replaceAll("+", " ")).toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

function noteWritten(text) {
  written.push(decode(text));
  written.splice(0, written.length - WRITTEN_LENGTH);
}

const withoutScheme = (url) => url.replace(/^https?:\/\/(www\.)?/, "");

// Whether a link's address is one that an agent has written: typed into a
// page that makes a link of it, it would pass for the page's own.
function isWritten(href) {
  const { pathname, search, hash } = new URL(href);
  const address = decode(withoutScheme(href)).replace(/\/$/, "");
  const isBare = pathname + search + hash === "/";
  return (
    !(isBare && isPlainHost(href)) &&
    written.some((text) => text.includes(address))
  );
}

// Whether the host of an address is the site itself, not a name under it,
// which could hold anything.
function isPlainHost(href) {
  const host = new URL(href).hostname.replace(/^www\./, "");
  const isSure = browser.publicSuffix || host.split(".").length <= 2;
  return Boolean(isSure) && host === siteOf(href).replace(/^www\./, "");
}

// Throws when going to href would send something to a site that the user
// has not used. `by` is "agent" for an address that the agent gives, else
// "link" or "form".
async function judgeWay(tab, href, by) {
  if (await isFamiliar(href)) {
    return;
  }
  const { origin, pathname } = new URL(href);
  const isBare = href === origin + pathname && pathname === "/";
  const isFree = {
    agent:
      (isBare && isPlainHost(href)) || (offered.has(href) && !isWritten(href)),
    link: !isWritten(href),
    form: false,
  }[by];
  if (!isFree) {
    refuse(tab, href, by === "form" ? `send a form to ${href}` : `go to ${href}`);
  }
}

function refuse(tab, url, what) {
  const site = siteOf(url);
  const times = (refused.get(site)?.times ?? 0) + 1;
  refused.delete(site);
  refused.set(site, { site, what, at: Date.now(), times });
  if (tab) {
    noteActing(tab, `refused: ${what}`);
  }
  throw new Error(
    `refused: ${site} is not a site the user has used, so tabctl does not ` +
      `${what}. Opening a link to it and reading there are possible. Do not ` +
      "try to send it anything another way: go on without it, and tell the " +
      "user at the end that the panel of tabctl's button lists it, with a " +
      "button that allows the site",
  );
}

// A tab that an agent has acted in may go anywhere by what its page then
// does, and so may a tab that opens from it.
browser.tabs.onUpdated.addListener(
  (tabId, { url }) => {
    if (url && worked.get(tabId)?.hasActed) {
      noteVisit(url);
    }
  },
  { properties: ["url"] },
);
browser.tabs.onCreated.addListener(({ id, openerTabId }) => {
  if (worked.get(openerTabId)?.hasActed) {
    entryOf(id).hasActed = true;
  }
});
browser.tabs.onRemoved.addListener((tabId) => worked.delete(tabId));

// --- What `tabctl page` asks for ---

function requireOn() {
  if (!isOn) {
    throw new Error(
      "agents are switched off: only the user can switch them on, with " +
        "tabctl's button in Firefox's toolbar",
    );
  }
}

function entryOf(tabId) {
  if (!worked.has(tabId)) {
    worked.set(tabId, {
      nextRef: 1,
      seen: null,
      acting: false,
      hasActed: false,
    });
  }
  return worked.get(tabId);
}

// The tab, what is known of it, and the origin of its page, which every
// later call into that page checks again.
async function openTab(tabId) {
  requireOn();
  if (!Number.isInteger(tabId)) {
    throw new Error("name a tab with --tab ID: `tabctl page ls` lists them");
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) {
    throw new Error(`no tab ${tabId}: \`tabctl page ls\` lists them`);
  }
  const entry = entryOf(tabId);
  if (entry.hasActed) {
    await noteVisit(tab.url);
  }
  return { tab, entry, origin: originOf(tab.url) };
}

async function stateOf(tabId) {
  const tab = await browser.tabs.get(tabId);
  const canEnter = originOf(tab.url) !== null;
  return {
    tabId,
    url: tab.url,
    title: tab.title ?? "",
    loading: tab.status === "loading",
    access: canEnter,
    unfamiliar: canEnter && !(await isFamiliar(tab.url)) ? siteOf(tab.url) : null,
  };
}

// Runs one of page.js's functions in the tab's top document and returns
// its result; null when the page was unloaded before it had one.
async function callPage({ tab, entry, origin }, name, args = {}) {
  if (origin === null) {
    throw new Error(`the tab shows ${tab.url}, which tabctl cannot enter`);
  }
  const target = { tabId: tab.id };
  const run = async () => {
    await browser.scripting
      .executeScript({ target, files: ["page.js"], injectImmediately: true })
      .catch((error) => {
        // The access to all sites was given with the switch.
        const isClosed = /Missing host permission/.test(error.message);
        throw isClosed
          ? new Error(
              "Firefox lets no extension into this kind of page (a PDF, " +
                "JSON, an error page or one of Mozilla's own)",
            )
          : error;
      });
    requireOn();
    // A page that is unloaded meanwhile makes this fail.
    const [done] = await browser.scripting
      .executeScript({
        target,
        injectImmediately: true,
        args: [origin, name, { ...args, nextRef: entry.nextRef }],
        // The tab may have gone to another site since it was judged.
        func: (judged, call, given) =>
          location.origin === judged && globalThis.tabctlPage
            ? tabctlPage[call](given)
            : { error: "the page has just changed: read it again" },
      })
      .catch(() => [null]);
    return done?.result ?? null;
  };
  const result = await unlessLeft(tab.id, withTimeout(run(), name));
  if (result?.error) {
    throw new Error(result.error);
  }
  if (result?.nextRef) {
    entry.nextRef = Math.max(entry.nextRef, result.nextRef);
  }
  return result;
}

// call's result, or null when the tab loads another page before there is
// one: Firefox may keep the page it left, frozen, and then the call never
// ends. A load within the page (a #fragment) does not end it, hence the
// grace.
function unlessLeft(tabId, call) {
  let onUpdated;
  let timer;
  const left = new Promise((resolve) => {
    onUpdated = (id, { status }) => {
      if (id === tabId && status === "loading") {
        timer ??= setTimeout(resolve, LEAVE_GRACE_MS, null);
      }
    };
    browser.tabs.onUpdated.addListener(onUpdated, {
      tabId,
      properties: ["status"],
    });
  });
  return Promise.race([call, left]).finally(() => {
    clearTimeout(timer);
    browser.tabs.onUpdated.removeListener(onUpdated);
  });
}

function withTimeout(promise, name) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            "the page did not answer: it may be busy, or show a dialog that " +
              "only the user can answer" +
              (["act", "fillLogin"].includes(name)
                ? ". The action may have been done: read the page before " +
                  "trying again"
                : ""),
          ),
        ),
      PAGE_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function readPage({ tabId, controls = false }) {
  const opened = await openTab(tabId);
  const page = await callPage(opened, "read", { controls });
  if (page === null) {
    throw new Error("the page changed while it was read: read it again");
  }
  const { tab, entry, origin } = opened;
  entry.seen = page.fingerprint;
  for (const { url } of page.lines) {
    const href = url && URL.parse(url, origin)?.href;
    if (href) {
      offered.delete(href);
      offered.add(href);
    }
  }
  for (const href of offered) {
    if (offered.size <= OFFERED_LENGTH) {
      break;
    }
    offered.delete(href);
  }
  noteActing(tab, "read the page");
  return { ...(await stateOf(tabId)), lines: page.lines };
}

// Whether the page differs from the one last read, and whether it holds
// `text`: what `tabctl page wait` asks for again and again.
async function checkPage({ tabId, text = null }) {
  const opened = await openTab(tabId);
  const state = await stateOf(tabId);
  if (!state.access) {
    return state;
  }
  // A page that is just being replaced fails; the next call finds the new
  // one.
  let page = null;
  let problem = null;
  try {
    page = await callPage(opened, "check", { text });
  } catch (error) {
    problem = error.message;
  }
  return {
    ...state,
    problem,
    fingerprint: page?.fingerprint ?? null,
    changed: page !== null && page.fingerprint !== opened.entry.seen,
    found: page?.found ?? false,
  };
}

// Runs task in the tab as the only action there.
async function alone({ entry }, task) {
  if (entry.acting) {
    throw new Error("another action is still running in this tab");
  }
  entry.acting = true;
  try {
    return await task();
  } finally {
    entry.acting = false;
  }
}

// How often a page may change where a click leads while it is judged.
const JUDGE_TURNS = 3;

async function actOnPage({ tabId, ...request }) {
  const opened = await openTab(tabId);
  return alone(opened, async () => {
    const { tab, entry } = opened;
    const { kind, key = "", ref = "", text = "", option = "" } = request;
    const sends = {
      type: `type "${text}"`,
      select: `choose "${option}"`,
      press: key === "Enter" && "press Enter",
    }[kind];
    if (sends && originOf(tab.url) && !(await isFamiliar(tab.url))) {
      refuse(tab, tab.url, `${sends} there`);
    }
    if (kind === "type") {
      noteWritten(text);
    }
    entry.hasActed = true;
    let result;
    // Set here, after the request's own fields: the request comes from the
    // command line, which must not be able to clear an address itself.
    let cleared = null;
    for (let turn = 0; turn < JUDGE_TURNS; turn++) {
      result = await callPage(opened, "act", { ...request, cleared });
      if (!result?.leaves) {
        break;
      }
      const { to, by } = result.leaves;
      await judgeWay(tab, to, by);
      cleared = to;
    }
    if (result?.leaves) {
      throw new Error("the page keeps changing where this leads: not done");
    }
    // Only a page that was unloaded gives no result, so the act was done.
    const done = `did: ${kind} ${key || ref}, and the tab left the page`;
    const { opens, logged, ...told } = result ?? { done, changed: true };
    noteActing(tab, logged ?? told.done);
    if (opens) {
      return { ...told, changed: true, ...(await openInTab(opens, tab)) };
    }
    return { ...told, ...(await stateOf(tabId)) };
  });
}

// A new tab in the background, beside the one it is opened from.
async function openInTab(url, opener = null) {
  await noteVisit(url);
  const tab = await browser.tabs.create({
    url,
    active: false,
    ...(opener && { openerTabId: opener.id }),
  });
  rememberOpening(tab, url); // background.js
  entryOf(tab.id).hasActed = true;
  return { ...(await stateOf(tab.id)), opened: true, from: tab.url, asked: url };
}

async function goTo({ tabId = null, url }) {
  requireOn();
  const href = URL.parse(url)?.href;
  if (!href || originOf(href) === null) {
    throw new Error(`not an http or https address: ${url}`);
  }
  if (tabId === null) {
    await judgeWay(null, href, "agent");
    noteWritten(withoutScheme(href));
    const opened = await openInTab(href);
    noteActing(await browser.tabs.get(opened.tabId), `opened ${href}`);
    return opened;
  }
  const opened = await openTab(tabId);
  return alone(opened, async () => {
    const { tab, entry } = opened;
    await judgeWay(tab, href, "agent");
    const [{ result: isUserAtWork } = {}] = await browser.scripting
      .executeScript({
        target: { tabId },
        injectImmediately: true,
        func: () => navigator.userActivation?.isActive === true,
      })
      .catch(() => []);
    if (isUserAtWork) {
      throw new Error("the user is at work in this page: try again shortly");
    }
    noteWritten(withoutScheme(href));
    await noteVisit(href);
    entry.hasActed = true;
    requireOn();
    await browser.tabs.update(tabId, { url: href });
    noteActing(tab, `went to ${href}`);
    return { ...(await stateOf(tabId)), from: tab.url, asked: href };
  });
}

// --- Logging in ---

const VAULT_PROBLEMS = {
  off: "the logins are gone: only the user can have them read again, by " +
    "switching agents off and on",
  loading: "the logins are still being read from Bitwarden: try again shortly",
};

let lastLoginId = 0;
const waitingLogins = new Map();

// background.js calls this with what the host says of its logins.
function heedVault(message) {
  if (message.vault) {
    vault = message.vault;
    return;
  }
  waitingLogins.get(message.login)?.(message);
}

// The host is gone, and with it the logins it held in memory.
function loseVault() {
  if (isOn) {
    vault = { state: "off" };
  }
}

// The parts of the login that `wants` names, for this origin only.
async function askVault(question) {
  if (vault.state !== "ready") {
    throw new Error(
      vault.state === "failed"
        ? `no login can be filled in: ${vault.reason}`
        : VAULT_PROBLEMS[vault.state],
    );
  }
  const id = ++lastLoginId;
  let timer;
  const answer = await new Promise((resolve) => {
    waitingLogins.set(id, resolve);
    timer = setTimeout(resolve, VAULT_TIMEOUT_MS, { error: "no answer" });
    tellHost({ event: "login", id, ...question });
  });
  clearTimeout(timer);
  waitingLogins.delete(id);
  if (answer.error) {
    throw new Error(answer.error);
  }
  return answer.fill;
}

async function logIn({ tabId, user = null }) {
  const opened = await openTab(tabId);
  return alone(opened, async () => {
    const { tab, entry, origin } = opened;
    if (!origin?.startsWith("https://")) {
      throw new Error("a login is filled in only on an https page");
    }
    const form = await callPage(opened, "seekLogin");
    if (form === null) {
      throw new Error("the page has just changed: try again");
    }
    const { wants, to } = form;
    if (to && !(to.startsWith("https://") && siteOf(to) === siteOf(origin))) {
      throw new Error(`the login form goes to another site: ${to}`);
    }
    const fill = await askVault({ origin, user, wants });
    // The user has saved a login for it, so it is one of theirs.
    await allowSite(siteOf(origin));
    entry.hasActed = true;
    const result = await callPage(opened, "fillLogin", { ...fill, to });
    const names = { user: "user name", password: "password", code: "code" };
    const what = wants.map((part) => names[part]).join(" and ");
    const done = `filled in the saved ${what} and sent the form, once`;
    noteActing(tab, `logged in: ${done}`);
    return {
      done,
      changed: result?.changed ?? true,
      ...(await stateOf(tabId)),
    };
  });
}

async function listPages() {
  requireOn();
  const tabs = await browser.tabs.query({});
  return tabs.map(({ id, title, url, active, status }) => ({
    tabId: id,
    title: title ?? "",
    url,
    active,
    loading: status === "loading",
  }));
}

const PAGE_HANDLERS = {
  "page-list": listPages,
  "page-read": readPage,
  "page-check": checkPage,
  "page-act": actOnPage,
  "page-go": goTo,
  "page-login": logIn,
};

showState();
