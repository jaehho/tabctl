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
// By when the host says that it has begun to read the logins.
const VAULT_ACK_MS = 3000;
// Longer than an action watches the page for a change (page.js, NOTICE_MS).
const LEAVE_GRACE_MS = 1000;
// How long a click on "Switch on" waits for the one in Firefox's prompt.
const SWITCH_MS = 60000;
// How long the button shows that an agent has just acted.
const ACTING_MS = 1500;
const LOG_LENGTH = 1000;
const REFUSED_LENGTH = 100;

let isOn = false;
// Why agents were switched off, if the user did not do it.
let stopped = null;
// Why nothing can be written to the record, and so nothing done.
let logProblem = null;
let switchedAt = 0;

// The tabs agents have worked in since they were switched on, by tab id: {
//   nextRef: the number of the next element reference; it only grows, so
//     a reference from an earlier page never names an element of a later one,
//   seen, checked: the page as last read and as last looked at, each as a
//     number that stands for what it showed (numberOf),
//   shown: the last such number, and shownAs what it stands for,
//   login: {origin, user} of the login last filled in here, for a site that
//     asks for the password or a code on a page of its own,
//   acting: whether an action is running,
//   hasActed: whether an agent has done more there than read, so that where
//     the tab goes next may be the agent's doing }
const worked = new Map();

// What agents did, oldest first, as `recorded` writes it down.
const log = [];
// What was refused, by site: {site, what, at, times}.
const refused = new Map();

// The addresses of links on pages that agents have read, and what they
// wrote themselves: the text they typed, what the field then held, and the
// addresses they went to.
const offered = new Set();
const written = [];
const OFFERED_LENGTH = 50000;
const WRITTEN_LENGTH = 1000;

// The logins that the host holds (src/tabctl/vault.py): {state, count,
// missed, reason}; and the sites that they are for.
let vault = { state: "off" };
let loginSites = new Set();
// The passwords and codes filled in since agents were switched on, as
// {site, forms: how a page or an address may write it}.
const filled = [];

// --- The switch ---

async function switchOn() {
  if (isOn || !(await browser.permissions.contains(ACCESS))) {
    return;
  }
  switchedAt = 0;
  isOn = true;
  vault = { state: "loading" };
  stopped = null;
  logProblem = null;
  if (!tellHost({ event: "agents", on: true }, { isSigned: true })) {
    logProblem = "tabctl's command on this computer is not running or too old";
    vault = { state: "failed", reason: logProblem };
  }
  setTimeout(() => {
    if (vault.state === "loading" && !vault.isBegun) {
      vault = {
        state: "failed",
        reason: "the tabctl command on this computer is older than the extension",
      };
    }
  }, VAULT_ACK_MS);
  showState();
}

function switchOff() {
  isOn = false;
  switchedAt = 0;
  worked.clear();
  offered.clear();
  written.length = 0;
  filled.length = 0;
  familiar.clear();
  loginSites = new Set();
  vault = { state: "off" };
  tellHost({ event: "agents", on: false }, { isSigned: true });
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

// --- What the button and its panel show ---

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
          ? `An agent is at work on ${last.site}`
          : "Agents may work in all tabs: click to see what they did or to " +
            "switch them off",
    }),
  ]) {
    set?.catch(() => {});
  }
}

function showActing() {
  actingUntil = Date.now() + ACTING_MS;
  showState();
  setTimeout(showState, ACTING_MS + 100);
}

// How much of what was typed, and of a message or an address, is written
// down.
const TYPED_LIMIT = 40;
const SAID_LIMIT = 300;
const ADDRESS_LIMIT = 2000;
// How long the host may take to write an entry.
const LOG_TIMEOUT_MS = 2000;
// A wait looks at the page again and again: one entry for as long as the
// looks come this close together, and a new one now and then.
const LOOK_GAP_MS = 5000;
const LOOK_ENTRY_MS = 60000;

// Says how much is left out: a long address may carry something away.
const shorten = (text, limit) =>
  text.length > limit
    ? `${text.slice(0, limit)}… (${text.length} characters)`
    : text;

// For the record and the panel: a page's or an agent's words on one line,
// without characters that cannot be seen and without filled-in passwords.
const clean = (words, limit = SAID_LIMIT) =>
  words &&
  shorten(
    withoutSecrets(String(words), null)
      .replace(/[\p{Cc}\p{Z}]+/gu, " ")
      .replace(/[\p{C}]/gu, ""),
    limit,
  );

const waitingEntries = new Map();

const compact = (entry) =>
  Object.fromEntries(
    Object.entries(entry).filter(([, value]) => value || value === 0),
  );

// Has the host write to disk what is about to be done, and throws if it is
// not known to be written.
async function writeFirst(request, entry) {
  let timer;
  const answer = await new Promise((resolve) => {
    waitingEntries.set(request, resolve);
    timer = setTimeout(resolve, LOG_TIMEOUT_MS, { error: "no answer" });
    if (!tellHost({ event: "log", request, entry }, { isSigned: true })) {
      resolve({ error: "tabctl's native host is gone" });
    }
  });
  clearTimeout(timer);
  waitingEntries.delete(request);
  logProblem = answer.error ?? null;
  if (answer.error) {
    throw new Error(
      `not done, since it cannot be written to the record: ${answer.error}`,
    );
  }
}

// What a command asks for. A look at the page tells the element's name, and
// whether what is typed there may be written down.
async function describeRequest(command, args) {
  const { tabId = null, url, kind, key, ref, text, option, user, to } = args;
  const record = {
    at: Date.now(),
    command: command === "act" ? String(kind) : command,
    tabId,
    to: url ?? to,
    key: key ?? option ?? user,
    text: kind === "type" ? null : text,
  };
  if (!isOn || tabId === null) {
    return record;
  }
  try {
    const opened = await enterTab(tabId, record);
    if (ref) {
      const { result } = await callPage(opened, "look", { ref });
      record.element = result?.element;
      record.isSecret = result?.isSecret;
    }
  } catch (error) {
    // The handler meets the same problem, and reports it.
    record.said = String(error.message ?? error);
  }
  if (kind === "type") {
    record.text = record.element && !record.isSecret ? String(text) : null;
  }
  return record;
}

const toEntry = ({ command, tabId, address, to, element, key, text }) =>
  compact({
    command: clean(command),
    tab: tabId,
    address: clean(address, ADDRESS_LIMIT),
    to: clean(to, ADDRESS_LIMIT),
    element: clean(element),
    key: clean(key),
    text: clean(text, TYPED_LIMIT),
  });

// The last look of a wait: {what, at, writtenAt}.
let lastLook = null;

function isSameLook(command, { tabId, address, text, at }) {
  if (command !== "check") {
    return false;
  }
  const what = JSON.stringify([tabId, address, text]);
  const goesOn =
    lastLook?.what === what &&
    at - lastLook.at < LOOK_GAP_MS &&
    at - lastLook.writtenAt < LOOK_ENTRY_MS;
  lastLook = { what, at, writtenAt: goesOn ? lastLook.writtenAt : at };
  return goesOn;
}

// Runs the handler of a `tabctl page` command, once the host has written it
// down, and answers {result or error, log}: the host writes the log too,
// which is how it ended. The panel shows the same record, with the text
// around an element, which is the page's and stays off the disk. A handler
// adds to `record` what only it knows: {to, element, around, effect, text,
// said}.
async function recorded(request, command, handler, args) {
  const record = await describeRequest(command, args);
  record.request = request;
  const goesOn = isSameLook(command, record);
  let answer;
  try {
    if (!goesOn) {
      await writeFirst(request, toEntry(record));
    }
    record.said = null;
    answer = { result: await handler(args, record) };
    record.result = "done";
  } catch (error) {
    const message = String(error.message ?? error);
    answer = { error: message };
    record.result = message.startsWith("refused:") ? "refused" : "failed";
    record.said = message;
    record.element ??= error.element;
  }
  const { address, to, element, around, effect, result, said } = record;
  if (isOn && !["check", "list"].includes(command)) {
    log.push({
      ...toEntry(record),
      at: record.at,
      tabId: record.tabId,
      site: clean(siteOf(address || to || "")),
      around: clean(around) ?? "",
      said: clean(said),
      effect,
      result,
      text: null,
    });
    log.splice(0, log.length - LOG_LENGTH);
    showActing();
  }
  const { to: goal, element: name } = toEntry({ to, element });
  const ended = {
    tab: record.tabId,
    result,
    effect,
    element: name,
    to: goal,
    said: clean(said),
  };
  return { ...answer, log: goesOn ? null : compact(ended) };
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
      stopped,
      logProblem,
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

// How long after an agent went to a site its record stays, whatever is
// deleted from the history.
const RECORD_MIN_MS = 3600000;

// By site: {agentAt: when an agent first went there, allowed: whether the
// user has allowed it}. A site that no agent has gone to is not here.
let sites = null;
// Sites found to be familiar since agents were switched on, so that a long
// history is not searched again and again.
const familiar = new Set();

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
function webOriginOf(url) {
  const parsed = URL.parse(url);
  return /^https?:$/.test(parsed?.protocol) ? parsed.origin : null;
}

// The domain that someone has registered, null where there is none: Firefox
// throws for what is no host name, such as that of about:blank.
function domainOf(host) {
  try {
    return browser.publicSuffix.getDomain(host);
  } catch {
    return null;
  }
}

// What a site is known by: its domain, or the host where there is none.
function siteOf(url) {
  const host = URL.parse(url)?.hostname ?? "";
  return domainOf(host) ?? host;
}

// Records an address that `tabctl open` or `goto` is about to load, since an
// agent may be the one who runs it. For someone who has never switched agents
// on, nothing is written down.
async function noteOpening(url) {
  if (browser.history) {
    await noteVisit(url).catch((error) =>
      console.warn("tabctl: cannot note a visit:", error.message),
    );
  }
}

// Records that an agent goes to url, before the visit is in the history.
async function noteVisit(url) {
  const known = await readSites();
  const site = siteOf(url);
  if (webOriginOf(url) !== null && !known.has(site)) {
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

// Whether the user has used this site before an agent went there, has
// allowed it, or has a login saved for it.
async function isFamiliar(url) {
  const site = siteOf(url);
  if (familiar.has(site) || loginSites.has(site)) {
    return true;
  }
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
  const isUsed = (visits ?? []).some((v) => v.title && siteOf(v.url) === site);
  if (isUsed && isOn) {
    familiar.add(site);
  }
  return isUsed;
}

// When the user deletes a site from the history, what is kept here of it
// goes too.
async function forgetSites({ allHistory, urls }) {
  familiar.clear();
  const known = await readSites();
  const gone = allHistory ? [...known.keys()] : new Set(urls.map(siteOf));
  for (const site of gone) {
    const { agentAt, allowed } = known.get(site) ?? { allowed: true };
    if (allowed || (!allHistory && Date.now() - agentAt < RECORD_MIN_MS)) {
      continue;
    }
    const left = allHistory
      ? []
      : await browser.history.search({
          text: site,
          startTime: 0,
          maxResults: VISITS_LIMIT,
        });
    if (!left.some((v) => siteOf(v.url) === site)) {
      known.delete(site);
    }
  }
  await saveSites();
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

// `isTyped` tells what the agent gave itself from what a field then held.
function noteWritten(text, { isTyped = true } = {}) {
  written.push({ text: decode(text), isTyped });
  written.splice(0, written.length - WRITTEN_LENGTH);
}

const withoutScheme = (url) => url.replace(/^https?:\/\/(www\.)?/, "");

// Whether an address is a link's on a page that an agent has read, not one it
// made up.
const isOffered = (href) => offered.has(href) && !isWritten(href);

// Notes an address that an agent goes to by naming it.
function noteGiven(href) {
  if (!isOffered(href)) {
    noteWritten(withoutScheme(href));
  }
}

// Whether a link's address is one that an agent has written: typed into a
// page that makes a link of it, it would pass for the page's own.
function isWritten(href) {
  const { pathname, search, hash } = new URL(href);
  const address = decode(withoutScheme(href)).replace(/\/$/, "");
  const isBare = pathname + search + hash === "/";
  const typed = written.filter((w) => w.isTyped).map((w) => w.text);
  return (
    !(isBare && isPlainHost(href)) &&
    // Also one that was typed in pieces.
    [...written.map((w) => w.text), typed.join("")].some((text) =>
      text.includes(address),
    )
  );
}

// Whether an address names a registered domain and nothing else, since a name
// under it, a port or the digits of an IP address could hold anything.
function isPlainHost(href) {
  const { hostname, port, username, password } = new URL(href);
  const host = hostname.replace(/^www\./, "");
  const isSure = browser.publicSuffix
    ? domainOf(hostname) !== null
    : /^[^.:]+\.[^.:]*[a-z][^.:]*$/i.test(host);
  return (
    isSure &&
    port + username + password === "" &&
    host === siteOf(href).replace(/^www\./, "")
  );
}

// Throws when going to href would send something to a site that the user
// has not used. `by` is "agent" for an address that the agent gives, else
// "link" or "form".
async function judgeWay(href, by) {
  if (await isFamiliar(href)) {
    return;
  }
  const isBare = href === `${new URL(href).origin}/`;
  const isFree = {
    agent:
(isBare && isPlainHost(href)) || isOffered(href),
    link: !isWritten(href),
    form: false,
  }[by];
  if (!isFree) {
    refuse(href, by === "form" ? `send a form to ${href}` : `go to ${href}`);
  }
}

// `short` is what for the agent and the record, where it is too long for them.
function refuse(url, what, short = what) {
  const site = siteOf(url);
  const times = (refused.get(site)?.times ?? 0) + 1;
  refused.delete(site);
  refused.set(site, { site, what, at: Date.now(), times });
  if (refused.size > REFUSED_LENGTH) {
    refused.delete(refused.keys().next().value);
  }
  throw new Error(
    `refused: ${site} is not a site the user has used, so tabctl does not ` +
      `${shorten(short, SAID_LIMIT)}. Opening a link to it and reading there are possible. Do not ` +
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
      checked: null,
      shown: 0,
      shownAs: null,
      login: null,
      acting: false,
      hasActed: false,
    });
  }
  return worked.get(tabId);
}

// The tab, what is known of it, and the origin of its page, which every
// later call into that page checks again.
async function enterTab(tabId, record) {
  requireOn();
  if (!Number.isInteger(tabId)) {
    throw new Error("name a tab with --tab ID: `tabctl page ls` lists them");
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) {
    throw new Error(`no tab ${tabId}: \`tabctl page ls\` lists them`);
  }
  record.address = tab.url;
  const entry = entryOf(tabId);
  if (entry.hasActed) {
    await noteVisit(tab.url);
  }
  return { tab, entry, origin: webOriginOf(tab.url) };
}

// What may be told of a tab's address and title.
function tellTab({ url, title = "" }) {
  return withoutSecrets({ url, title }, url);
}

async function stateOf(tabId) {
  const tab = await browser.tabs.get(tabId);
  const canEnter = webOriginOf(tab.url) !== null;
  return {
    tabId,
    ...tellTab(tab),
    loading: tab.status === "loading",
    access: canEnter,
    unfamiliar: canEnter && !(await isFamiliar(tab.url)) ? siteOf(tab.url) : null,
  };
}

// Runs one of page.js's functions in the tab's top document, or in the
// document given and in no other, and returns {result, documentId}; the
// result is null when the page was unloaded before it had one.
async function callPage({ tab, entry, origin }, name, args = {}, document = null) {
  if (origin === null) {
    throw new Error(`the tab shows ${tab.url}, which tabctl cannot enter`);
  }
  const target = { tabId: tab.id, ...(document && { documentIds: [document] }) };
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
    return done;
  };
  const done = await unlessLeft(tab.id, withTimeout(run(), name));
  const result = withoutSecrets(done?.result ?? null, tab.url);
  if (result?.error) {
    const { error, element } = result;
    throw Object.assign(new Error(error), { element });
  }
  if (result?.nextRef) {
    entry.nextRef = Math.max(entry.nextRef, result.nextRef);
  }
  return { result, documentId: done?.documentId ?? null };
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

// A number that changes when what a page shows does. What it stands for
// stays here: a hash would tell a guess at something secret from the truth.
function numberOf(entry, { url, whole }) {
  const shownAs = url + JSON.stringify(whole);
  if (shownAs !== entry.shownAs) {
    entry.shownAs = shownAs;
    entry.shown++;
  }
  return entry.shown;
}

async function readPage({ tabId, controls = false }, record) {
  const opened = await enterTab(tabId, record);
  const { result: page } = await callPage(opened, "read", { controls });
  if (page === null) {
    throw new Error("the page changed while it was read: read it again");
  }
  const { entry, origin } = opened;
  entry.seen = numberOf(entry, page);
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
  return { ...(await stateOf(tabId)), lines: page.lines };
}

function hasText({ whole }, text) {
  const wanted = text.replace(/\s+/g, " ").trim().toLowerCase();
  return whole.some(({ name, value }) =>
    `${name ?? ""}\n${value ?? ""}`.toLowerCase().includes(wanted),
  );
}

// Whether the page differs from the one last read, whether it still shows
// what it did at the last call, and whether it holds `text`: what `tabctl
// page wait` asks for again and again.
async function checkPage({ tabId, text = null }, record) {
  const opened = await enterTab(tabId, record);
  const { entry } = opened;
  const state = await stateOf(tabId);
  if (!state.access) {
    return state;
  }
  // A page that is just being replaced fails; the next call finds the new
  // one.
  let page = null;
  let problem = null;
  try {
    ({ result: page } = await callPage(opened, "read"));
  } catch (error) {
    problem = error.message;
  }
  const before = entry.checked;
  entry.checked = page && numberOf(entry, page);
  return {
    ...state,
    problem,
    isRead: page !== null,
    changed: page !== null && entry.checked !== entry.seen,
    still: page !== null && entry.checked === before,
    found: page !== null && text !== null && hasText(page, String(text)),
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

// Throws, on a site that the user has not used, when an action would send
// something there.
async function judgeAct({ tab }, request, record) {
  const { kind, key, text = "", option = "" } = request;
  const isSending =
    ["type", "select"].includes(kind) || (kind === "press" && key === "Enter");
  if (
    !isSending ||
    webOriginOf(tab.url) === null ||
    (await isFamiliar(tab.url))
  ) {
    return;
  }
  if (record.isSecret) {
    throw new Error(
      `${record.element} takes a password, card or code, which agents do not type`,
    );
  }
  const sayWith = (words) =>
    ({
      type: `type "${words(text)}" there`,
      select: `choose "${words(option)}" there`,
      press: "press Enter there",
    })[kind];
  refuse(
    tab.url,
    sayWith(String),
    sayWith((words) => shorten(String(words), TYPED_LIMIT)),
  );
}

async function actOnPage({ tabId, ...request }, record) {
  const opened = await enterTab(tabId, record);
  return alone(opened, async () => {
    const { tab, entry } = opened;
    const { kind, key = "", ref = "", text = "" } = request;
    await judgeAct(opened, request, record);
    if (kind === "type") {
      noteWritten(text);
    }
    entry.hasActed = true;
    let result;
    // Set here, after the request's own fields: the request comes from the
    // command line, which must not be able to clear an address itself.
    let cleared = null;
    for (let turn = 0; turn < JUDGE_TURNS; turn++) {
      ({ result } = await callPage(opened, "act", { ...request, cleared }));
      if (!result?.leaves) {
        break;
      }
      const { to, by } = result.leaves;
      Object.assign(record, { to, element: result.element ?? record.element });
      await judgeWay(to, by);
      await writeFirst(record.request, toEntry(record));
      cleared = to;
    }
    if (result?.leaves) {
      throw new Error("the page keeps changing where this leads: not done");
    }
    // Only a page that was unloaded gives no result, so the act was done.
    const done = `did: ${kind} ${key || ref}, and the tab left the page`;
    const { opens, holds, element, around, effect, to, ...told } = result ?? {
      effect: "press",
      done,
      changed: true,
    };
    Object.assign(record, { around, effect, to, said: told.done });
    record.element = element ?? record.element;
    if (holds) {
      noteWritten(holds, { isTyped: false });
    }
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

async function goTo({ tabId = null, url }, record) {
  requireOn();
  const href = URL.parse(url)?.href;
  Object.assign(record, { to: href, effect: "open" });
  if (!href || webOriginOf(href) === null) {
    throw new Error(`not an http or https address: ${url}`);
  }
  if (tabId === null) {
    await judgeWay(href, "agent");
    noteGiven(href);
    const made = await openInTab(href);
    record.tabId = made.tabId;
    return made;
  }
  const opened = await enterTab(tabId, record);
  return alone(opened, async () => {
    const { tab, entry } = opened;
    await judgeWay(href, "agent");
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
    noteGiven(href);
    await noteVisit(href);
    entry.hasActed = true;
    requireOn();
    await browser.tabs.update(tabId, { url: href });
    return { ...(await stateOf(tabId)), from: tellTab(tab).url, asked: href };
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

// background.js calls this with what the host says for itself.
function heedHost(message) {
  if (message.logged !== undefined) {
    waitingEntries.get(message.logged)?.(message);
    return;
  }
  if (message.logProblem !== undefined) {
    logProblem = message.logProblem;
    return;
  }
  if (message.vault) {
    const { hosts = [], ...told } = message.vault;
    if (isOn) {
      vault = { ...told, isBegun: true };
      const address = (host) => `https://${host.includes(":") ? `[${host}]` : host}`;
      loginSites = new Set(hosts.map((host) => siteOf(address(host))));
    }
    return;
  }
  waitingLogins.get(message.login)?.(message);
}

// The host is gone, and with it the logins it held in memory. Whatever
// answers next in its place, the user decides whether agents go on.
function loseHost() {
  if (isOn) {
    switchOff();
    stopped = "tabctl's native host stopped, so agents were switched off.";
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
    tellHost({ event: "login", id, ...question }, { isSigned: true });
  });
  clearTimeout(timer);
  waitingLogins.delete(id);
  if (answer.error) {
    throw new Error(answer.error);
  }
  return answer.fill;
}

// Keeps text from being told to anyone, wherever the site then shows it.
function keepSecret(text, site) {
  const encoded = encodeURIComponent(text);
  const forms = [
    text,
    text.replace(/\s+/g, " ").trim(),
    encoded,
    encoded.replaceAll("%20", "+"),
    encodeURI(text),
  ];
  filled.push({
    site,
    text,
    // One of a few letters would be found in every other word.
    forms: [...new Set(forms)].filter((form) => form.length >= SECRET_MIN),
  });
}
const SECRET_MIN = 4;

// told, a value to be told of the page at url, without what was filled in on
// that site. What an agent has typed itself stays, or it could type guesses
// and see which of them is taken out.
// With null for url, whatever the site and whoever wrote it.
function withoutSecrets(told, url) {
  if (filled.length === 0) {
    return told;
  }
  const site = siteOf(url ?? "");
  const forms = filled
    .filter(
      ({ site: its, text }) =>
        url === null ||
        (its === site &&
          !written.some((w) => w.isTyped && w.text.includes(decode(text)))),
    )
    .flatMap((secret) => secret.forms);
  const clean = (value) => {
    if (typeof value === "string") {
      return forms.reduce((said, form) => said.replaceAll(form, "[secret]"), value);
    }
    if (Array.isArray(value)) {
      return value.map(clean);
    }
    return value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]))
      : value;
  };
  return forms.length > 0 ? clean(told) : told;
}

async function logIn({ tabId, user = null }, record) {
  const opened = await enterTab(tabId, record);
  return alone(opened, async () => {
    const { entry, origin } = opened;
    if (!origin?.startsWith("https://")) {
      throw new Error("a login is filled in only on an https page");
    }
    const { result: form, documentId } = await callPage(opened, "seekLogin");
    if (form === null) {
      throw new Error("the page has just changed: try again");
    }
    const { wants, to } = form;
    record.to = to;
    await writeFirst(record.request, toEntry(record));
    // A form may leave everything to the page's own script.
    const isFine =
      to === null ||
      /^javascript:/i.test(to) ||
      (to.startsWith("https://") && siteOf(to) === siteOf(origin));
    if (!isFine) {
      throw new Error(`the login form goes to another site: ${to}`);
    }
    const before = entry.login?.origin === origin ? entry.login.user : null;
    const fill = await askVault({ origin, user: user ?? before, wants });
    entry.login = { origin, user: fill.user };
    entry.hasActed = true;
    for (const part of ["password", "code"]) {
      if (fill[part]) {
        keepSecret(fill[part], siteOf(origin));
      }
    }
    requireOn();
    const { result } = await callPage(
      opened,
      "fillLogin",
      { ...fill, to },
      documentId,
    );
    const names = { user: "user name", password: "password", code: "code" };
    const what = wants.map((part) => names[part]).join(" and ");
    const done = `filled in the saved ${what} of ${fill.user} and sent the form, once`;
    Object.assign(record, { effect: "login", said: done });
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
  return tabs.map((tab) => ({
    tabId: tab.id,
    ...tellTab(tab),
    active: tab.active,
    loading: tab.status === "loading",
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
