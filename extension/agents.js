// What `tabctl page` may do, in which tabs, and since when. Agents are
// switched on and off by the user alone, in the panel of the toolbar
// button (panel.js): no message from the command line does it, and none
// may, since the agent is the one who sends them.
"use strict";

// Asked for when the user first switches agents on.
const ACCESS = {
  origins: ["http://*/*", "https://*/*"],
  // For turnAway; Firefox asks nothing about these two.
  permissions: ["webRequest", "webRequestBlocking"],
  data_collection: ["websiteContent"],
};

// All that one command may wait for stays below the host's PAGE_TIMEOUT_S
// (src/tabctl/host.py), so a page that does not answer is reported as such.
const PAGE_TIMEOUT_MS = 3000;
// A page of many thousand rows takes seconds to read, and so do large files to
// reach a page.
const LONG_TIMEOUT_MS = 8000;
const VAULT_TIMEOUT_MS = 1000;
// By when the host says that it has begun to read the logins.
const VAULT_ACK_MS = 3000;
// How often to look whether the tab still shows the page that was asked.
const LEFT_LOOK_MS = 250;
// How long after an agent's doing in a tab a login that Firefox itself would
// ask for is put down to the agent.
const AGENTS_LOAD_MS = 20000;
// How long a click on "Switch on" waits for the one in Firefox's prompt.
const SWITCH_MS = 60000;
// How long the button shows that an agent has just acted.
const ACTING_MS = 1500;
const LOG_LENGTH = 1000;

let isOn = false;
// Why agents were switched off, if the user did not do it.
let stopped = null;
// Why the record on disk is not being written.
let logProblem = null;
// How many entries the record misses since agents were switched on, and how
// many of them no later entry has told of yet.
let missed = 0;
let untold = 0;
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
//   actedAt: when an agent last did something there,
//   hasBegun: whether page.js got as far as the action itself,
//   doneAt: when an action there was last done,
//   isOwn: whether tabctl opened it,
//   asksLogin: whether a page was then not loaded since it wants a login,
//   sentLogin: whether page.js got as far as sending the login,
//   isLeaving: whether the tab has asked for another page since the fill }
const worked = new Map();
// Where references begin in a tab that agents have not worked in, above those
// from before agents were last switched off.
let firstRef = 1;

// What agents did, oldest first, as `recorded` writes it down.
const log = [];
// The logins that the host holds (src/tabctl/vault.py): {state, count,
// missed, reason}.
let vault = { state: "off" };
// The passwords and codes filled in since agents were switched on, as
// {site, pattern: whatever way a page or an address writes it}.
const filled = [];
// The commands that are being carried out. What they still tell after agents
// were switched off is told without what was filled in.
let running = 0;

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
  missed = 0;
  if (!tellHost({ event: "agents", on: true, missed: untold }, { isSigned: true })) {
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
  browser.webRequest.onAuthRequired.addListener(
    turnAway,
    { urls: ["<all_urls>"] },
    ["blocking"],
  );
  showState();
}

function switchOff() {
  isOn = false;
  switchedAt = 0;
  firstRef = Math.max(firstRef, ...[...worked.values()].map((e) => e.nextRef));
  worked.clear();
  uploads.clear();
  forgetFilled();
  browser.webRequest?.onAuthRequired.removeListener(turnAway);
  vault = { state: "off" };
  tellHost({ event: "agents", on: false, missed: untold }, { isSigned: true });
  showState();
}

function forgetFilled() {
  if (!isOn && running === 0) {
    filled.length = 0;
  }
}

// Firefox asks for the login of an HTTP server or proxy in a dialog that
// brings its tab forward, so the user's typing would go into it. What an agent
// has asked for is not loaded then.
function turnAway({ tabId, type }) {
  const entry = worked.get(tabId);
  if (!entry || Date.now() - entry.actedAt > AGENTS_LOAD_MS) {
    return {};
  }
  entry.asksLogin ||= type === "main_frame";
  return { cancel: true };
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
const AT_WORK = "the user is at work in this page: try again shortly";

const compact = (entry) =>
  Object.fromEntries(
    Object.entries(entry).filter(([, value]) => value || value === 0),
  );

// Has the host write to disk what is about to be done, and waits until it is
// there. Where it cannot be written, the panel says so and the work goes on.
async function writeFirst(request, about) {
  const telling = untold;
  untold = 0;
  const entry = compact({ ...about, missed: telling || null });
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
  if (answer.isLate || answer.error) {
    untold += telling;
  }
  if (answer.isLate) {
    throw new Error("the command had already been given up, so nothing was done");
  }
  logProblem = answer.error ?? null;
  if (answer.error) {
    noteMissed();
  }
}

function noteMissed() {
  missed++;
  untold++;
}

// What a command asks for. A look at the page tells the element's name, what
// the action does there as far as can be told, and whether what is typed there
// may be written down.
async function describeRequest(command, args) {
  const { tabId = null, url, kind, key, ref, text, option, user, to, by } = args;
  const { paths } = args;
  const record = {
    at: Date.now(),
    command: command === "act" ? String(kind) : command,
    tabId,
    by,
    files: paths?.map((path) => clean(path, ADDRESS_LIMIT)),
    to: url ?? to,
    key: key ?? option ?? user,
    text: kind === "type" ? null : text,
  };
  if (!isOn || tabId === null) {
    return record;
  }
  try {
    const opened = await enterTab(tabId, record);
    const isAbout = ref || kind === "press";
    if (isAbout || args.isRetry) {
      const { result } = await callPage(opened, "look", { ref, kind, key });
      record.isUserAtWork = result?.isUserAtWork;
      Object.assign(record, isAbout ? compact(result ?? {}) : {});
    }
  } catch (error) {
    // The handler meets the same problem, and reports it.
    record.said = String(error.message ?? error);
  }
  if (kind === "type") {
    record.text = record.element && !record.isPrivate ? String(text) : null;
  }
  return record;
}

// Any other address than one of the web is in the page's own words.
const goalOf = (to) =>
  !to || webOriginOf(to) ? to : (URL.parse(to)?.protocol ?? "no known address");

const toEntry = ({ command, tabId, address, to, element, key, text, files }) =>
  compact({
    command: clean(command),
    tab: tabId,
    address: clean(address, ADDRESS_LIMIT),
    // Where a scroll goes is a direction.
    to: clean(command === "scroll" ? to : goalOf(to), ADDRESS_LIMIT),
    element: clean(element),
    key: clean(key),
    text: clean(text, TYPED_LIMIT),
    files,
  });

// The last look of each command that waits, {at, writtenAt}, by the command's
// process and what it looks at.
const looks = new Map();

function isSameLook(command, { tabId, address, by, at }) {
  if (command !== "check") {
    return false;
  }
  const what = JSON.stringify([tabId, address, by]);
  for (const [other, look] of looks) {
    if (at - look.at >= LOOK_GAP_MS) {
      looks.delete(other);
    }
  }
  const last = looks.get(what);
  const goesOn = last !== undefined && at - last.writtenAt < LOOK_ENTRY_MS;
  looks.set(what, { at, writtenAt: goesOn ? last.writtenAt : at });
  return goesOn;
}

// Runs the handler of a `tabctl page` command, once the host has written it
// down, and answers {result or error, log}: the host writes the log too,
// which is how it ended. The panel shows the same record, with the text
// around an element, which is the page's and stays off the disk. A handler
// adds to `record` what only it knows: {to, element, around, effect, text,
// said}.
async function recorded(...asked) {
  running++;
  try {
    return await carryOut(...asked);
  } finally {
    running--;
    forgetFilled();
  }
}

async function carryOut(request, command, handler, args) {
  const record = await describeRequest(command, args);
  // The user may switch agents off while this runs, and looks for it then.
  const wasOn = isOn;
  if (args.isRetry && record.isUserAtWork) {
    // The first try is in the record.
    return { error: AT_WORK, log: null };
  }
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
    record.result = error.isUnclear ? "unclear" : "failed";
    record.said = message;
    record.element ??= error.element;
  }
  const { address, to, element, around, effect, result, said } = record;
  if (wasOn && !["check", "list"].includes(command)) {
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
  const { to: goal, element: name } = toEntry({ command: record.command, to, element });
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
// page can, and only the panel speaks for the user. page.js asks for a pause,
// since Firefox slows the timers of pages in the background.
browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.tab && Number.isFinite(message?.pauseMs)) {
    return new Promise((resolve) => setTimeout(resolve, message.pauseMs));
  }
  if (sender.tab && message?.takeFiles) {
    return takeFiles(message.takeFiles);
  }
  if (sender.tab && message?.filesArrived) {
    return noteArrival(message.filesArrived);
  }
  if (sender.tab && message?.begins) {
    const entry = worked.get(sender.tab.id);
    if (entry) {
      entry.hasBegun = true;
    }
    return Promise.resolve();
  }
  if (sender.tab && message?.sendsLogin) {
    // Agents may have been switched off meanwhile, or the command given up.
    const entry = worked.get(sender.tab.id);
    const isOver = !entry?.acting;
    const isLeaving = Boolean(entry?.isLeaving);
    if (!isOver) {
      entry.sentLogin = !isLeaving;
    }
    return Promise.resolve({ isOver, isLeaving });
  }
  const panel = browser.runtime.getURL("panel.html");
  if (sender.tab || !sender.url?.startsWith(panel)) {
    return undefined;
  }
  const answers = {
    state: async () => ({
      isOn,
      stopped,
      logProblem,
      missed,
      vault,
      access: ACCESS,
      log: log.toReversed(),
    }),
    "switching-on": async () => {
      switchedAt = Date.now();
    },
    "switch-on": switchOn,
    "switch-off": async () => switchOff(),
  };
  return Object.hasOwn(answers, message.what)
    ? answers[message.what]()
    : undefined;
});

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

browser.tabs.onRemoved.addListener((tabId) => worked.delete(tabId));

// Without a listener Firefox updates the extension at once, which switches
// agents off and empties the panel's list. Otherwise the update waits until
// Firefox starts again.
browser.runtime.onUpdateAvailable.addListener(() => {
  if (!isOn && log.length === 0) {
    browser.runtime.reload();
  }
});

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
      nextRef: firstRef,
      seen: null,
      checked: null,
      shown: 0,
      shownAs: null,
      login: null,
      acting: false,
      actedAt: 0,
      hasBegun: false,
      doneAt: 0,
      isOwn: false,
      asksLogin: false,
      sentLogin: false,
      isLeaving: false,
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
  return { tab, entry: entryOf(tabId), origin: webOriginOf(tab.url) };
}

// What may be told of a tab's address and title.
function tellTab({ url, title = "" }) {
  return withoutSecrets({ url, title }, url);
}

async function stateOf(tabId) {
  const tab = await browser.tabs.get(tabId);
  return {
    tabId,
    ...tellTab(tab),
    loading: tab.status === "loading",
    access: webOriginOf(tab.url) !== null,
    asksLogin: worked.get(tabId)?.asksLogin ?? false,
  };
}

// The tab after something was done in it, as `done` tells.
async function stateAfter(tabId, done) {
  const state = await stateOf(tabId).catch(() => null);
  return state ? { done, ...state } : { done: `${done}, and the tab was closed` };
}

// What Firefox says only when no script has run (its ext-tabs-base.js).
const isReplaced = (error) => /^Invalid documentId/.test(error.message);
const NOT_LET_IN = /Missing host permission/;
const REPLACED = "the page had just changed, and nothing was done: read it again";

// Runs one of page.js's functions in the tab's top document, or in the
// document given and in no other, and returns {result, documentId}; the
// result is null when the page was unloaded before it had one.
async function callPage({ tab, entry, origin }, name, args = {}, document = null) {
  if (origin === null) {
    const error = `the tab shows ${tab.url}, which tabctl cannot enter`;
    throw Object.assign(new Error(error), { isShut: true });
  }
  if (tab.discarded) {
    // page.py waits for checkPage to load it, and asks again.
    throw new Error("Firefox has not loaded this tab yet: `tabctl page wait` does");
  }
  // After this nobody waits for the answer, so an action no longer starts.
  const isLong = name === "read" || (name === "act" && args.kind === "upload");
  const timeout = isLong ? LONG_TIMEOUT_MS : PAGE_TIMEOUT_MS;
  const until = Date.now() + timeout;
  const run = async () => {
    const [{ documentId }] = await browser.scripting
      .executeScript({
        target: { tabId: tab.id, ...(document && { documentIds: [document] }) },
        files: ["page.js"],
        injectImmediately: true,
      })
      .catch((error) => {
        if (isReplaced(error)) {
          throw new Error(REPLACED);
        }
        // The access to all sites was given with the switch.
        if (NOT_LET_IN.test(error.message)) {
          const shut =
            "Firefox shows something there that no extension can read: an " +
            "error page, as when the site did not answer, a PDF, JSON or " +
            "a page of Mozilla's own";
          throw Object.assign(new Error(shut), { isShut: true });
        }
        throw error;
      });
    requireOn();
    // A page that is unloaded meanwhile makes this fail.
    const call = browser.scripting
      .executeScript({
        target: { tabId: tab.id, documentIds: [documentId] },
        injectImmediately: true,
        args: [origin, name, { ...args, nextRef: entry.nextRef, until }],
        // The tab may have gone to another site meanwhile.
        func: (expected, call, given) =>
          location.origin === expected && globalThis.tabctlPage
            ? tabctlPage[call](given)
            : { error: "the page has just changed: read it again" },
      })
      .then(([done]) => done)
      .catch((error) => {
        if (isReplaced(error) || NOT_LET_IN.test(error.message)) {
          throw new Error(REPLACED);
        }
        return null;
      });
    return unlessLeft(tab.id, documentId, call);
  };
  const done = await withTimeout(run(), name, timeout);
  const result = withoutSecrets(done?.result ?? null, tab.url);
  if (result?.nextRef) {
    entry.nextRef = Math.max(entry.nextRef, result.nextRef);
  }
  if (result?.error) {
    const { error, element, isUnclear } = result;
    throw Object.assign(new Error(error), { element, isUnclear });
  }
  return { result, documentId: done?.documentId ?? null };
}

// call's result, or null once the tab shows another page than the one asked:
// Firefox may keep the page it left, frozen, and then the call never ends.
function unlessLeft(tabId, documentId, call) {
  let isOver = false;
  const left = async () => {
    while (!isOver) {
      await new Promise((resolve) => setTimeout(resolve, LEFT_LOOK_MS));
      const [shown] = await browser.scripting
        .executeScript({ target: { tabId }, injectImmediately: true, func: () => {} })
        .catch(() => [null]);
      if (shown?.documentId !== documentId) {
        return null;
      }
    }
    return null;
  };
  return Promise.race([call, left()]).finally(() => {
    isOver = true;
  });
}

function withTimeout(promise, name, timeout) {
  const isAct = ["act", "fillLogin"].includes(name);
  let timer;
  const late = new Promise((_, reject) => {
    const error = new Error(
      "the page did not answer: it may be busy, or show a dialog that only " +
        "the user can answer" +
        (isAct
          ? ". The action may have been done: read the page before trying again"
          : ""),
    );
    timer = setTimeout(
      () => reject(Object.assign(error, { isUnclear: isAct })),
      timeout,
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
  opened.entry.seen = numberOf(opened.entry, page);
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
  const { entry, tab } = opened;
  const state = await stateOf(tabId);
  if (!state.access) {
    return state;
  }
  if (tab.discarded) {
    Object.assign(entry, { actedAt: Date.now(), asksLogin: false });
    await browser.tabs.reload(tabId);
    return { ...state, loading: true };
  }
  // A page that is just being replaced fails; the next call finds the new
  // one.
  let page = null;
  let problem = null;
  try {
    ({ result: page } = await callPage(opened, "read"));
  } catch (error) {
    problem = error.message === REPLACED ? null : error.message;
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
  Object.assign(entry, { acting: true, actedAt: Date.now(), asksLogin: false });
  try {
    return await task();
  } finally {
    entry.acting = false;
  }
}

async function actOnPage({ tabId, ...request }, record) {
  const opened = await enterTab(tabId, record);
  return alone(opened, async () => {
    const { kind, key = "", ref = "" } = request;
    const { entry } = opened;
    entry.hasBegun = false;
    const { result } = await callPage(opened, "act", request);
    if (!result && kind === "upload" && !uploads.get(request.upload)?.arrived) {
      throw new Error("the page was left before it got the files: read it again");
    }
    if (!result && !entry.hasBegun) {
      const error =
        "the page was left, perhaps before the action: read the page before " +
        "trying again";
      throw Object.assign(new Error(error), { isUnclear: true });
    }
    entry.doneAt = Date.now();
    // Only a page that was unloaded gives no result, so the act was done.
    const done = `did: ${kind} ${key || ref}, and the tab left the page`;
    const { opens, element, around, effect, to, ...told } = result ?? {
      done,
      changed: true,
    };
    Object.assign(record, compact({ element, around, effect, to }));
    if (to === null) {
      record.to = null;
    }
    record.said = told.done;
    if (opens) {
      const made = await openInTab(opens, opened.tab);
      return { ...told, changed: true, ...made };
    }
    return { ...told, ...(await stateAfter(tabId, told.done)) };
  });
}

// A new tab in the background, beside the one it is opened from.
async function openInTab(url, opener = null) {
  const tab = await browser.tabs.create({
    url,
    active: false,
    ...(opener && { openerTabId: opener.id, windowId: opener.windowId }),
  });
  rememberOpening(tab, url); // background.js
  Object.assign(entryOf(tab.id), { actedAt: Date.now(), isOwn: true });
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
    const made = await openInTab(href);
    record.tabId = made.tabId;
    return made;
  }
  const opened = await enterTab(tabId, record);
  return alone(opened, async () => {
    const { entry, tab } = opened;
    const mayGo = entry.isOwn || tab.discarded;
    // Such as a PDF that an agent's click has opened: nothing of the user's is
    // in it as long as they have not been in the tab since.
    const isUntouched = !tab.active && tab.lastAccessed < entry.doneAt;
    const isEmpty = ["about:newtab", "about:home"].includes(tab.url);
    const { result } = await callPage(opened, "readyToLeave").catch((error) => {
      if (mayGo || (error.isShut && (isUntouched || isEmpty))) {
        return {};
      }
      throw new Error(
        "it cannot be told whether something in this tab is unsaved: " +
          `${error.message}. Without --tab the address opens in a new tab`,
      );
    });
    if (result === null && !mayGo) {
      throw new Error("the page has just changed: try again");
    }
    if (result?.isUserAtWork) {
      throw new Error(AT_WORK);
    }
    if (result?.asks) {
      throw new Error(`${result.asks}. Without --tab it opens in a new tab`);
    }
    requireOn();
    await browser.tabs.update(tabId, { url: href });
    entry.doneAt = Date.now();
    return { ...(await stateOf(tabId)), from: tellTab(opened.tab).url, asked: href };
  });
}

// --- Files ---

// What an agent is about to upload, by the number its command made up:
// {files, timer, arrived}. The files' bytes come in parts, since Firefox takes
// a message of at most 1 MiB from a host.
const uploads = new Map();
// Longer than a command waits for the user to be done in the page.
const UPLOAD_KEPT_MS = 60000;

function takePart({ upload, file, part, ...about }) {
  if (!isOn) {
    // The upload that follows is refused, and recorded.
    return;
  }
  if (!uploads.has(upload)) {
    uploads.set(upload, { files: [], timer: null });
  }
  const held = uploads.get(upload);
  clearTimeout(held.timer);
  held.timer = setTimeout(() => uploads.delete(upload), UPLOAD_KEPT_MS);
  held.files[file] ??= { ...about, parts: [] };
  held.files[file].parts.push(Uint8Array.fromBase64(part));
}

// The files of an upload, whose bytes are not kept any longer, or null when
// some are missing: a command that was held up sends the rest too late.
async function takeFiles({ upload, count }) {
  const held = uploads.get(upload);
  const files = Array.from({ length: count }, (_, i) => held?.files[i]);
  if (held) {
    held.files = [];
  }
  const whole = await Promise.all(
    files.map(async ({ parts, ...about } = { parts: [] }) => ({
      ...about,
      data: await new Blob(parts).arrayBuffer(),
    })),
  );
  return whole.every(({ size, data }) => data.byteLength === size) ? whole : null;
}

async function noteArrival(upload) {
  requireOn();
  uploads.get(upload).arrived = true;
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
    if (message.isMissed) {
      noteMissed();
    } else {
      // The entry of the switch, which was written, has told of them.
      untold = 0;
    }
    return;
  }
  if (message.vault) {
    if (isOn) {
      vault = { ...message.vault, isBegun: true };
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

// Keeps text from being told to anyone, wherever the site then shows it. Each
// character may stand as it is or as an address encodes it, since forms,
// scripts and Firefox each encode others.
function keepSecret(text, site) {
  const said = text.replace(/\s+/g, " ").trim();
  // One of a few letters would be found in every other word.
  if (said.length < SECRET_MIN) {
    return;
  }
  const parts = [...said].map((char) => {
    const encoded = [...new TextEncoder().encode(char)]
      .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
      .join("")
      .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    if (char === " ") {
      return "(?:\\s|\\+|%(?:20|09|0[aAdD]))+";
    }
    // page.js quotes a name with its " made '.
    return `(?:${encoded}|${char === '"' ? `["']` : RegExp.escape(char)})`;
  });
  filled.push({ site, pattern: new RegExp(parts.join(""), "gu") });
}
const SECRET_MIN = 4;

// told, a value to be told of the page at url, without what was filled in on
// that site, or on any site with null for url.
function withoutSecrets(told, url) {
  if (filled.length === 0) {
    return told;
  }
  const site = siteOf(url ?? "");
  const patterns = filled
    .filter((secret) => url === null || secret.site === site)
    .map((secret) => secret.pattern);
  const clean = (value) => {
    if (typeof value === "string") {
      return patterns.reduce((said, one) => said.replace(one, "[secret]"), value);
    }
    if (Array.isArray(value)) {
      return value.map(clean);
    }
    return value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]))
      : value;
  };
  return patterns.length > 0 ? clean(told) : told;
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
    const goal = webOriginOf(to) ? to : null;
    record.to = goal;
    // A form may leave everything to the page's own script.
    const isFine =
      to === null ||
      /^javascript:/i.test(to) ||
      (to.startsWith("https://") && siteOf(to) === siteOf(origin));
    if (!isFine) {
      throw new Error(
        goal
          ? `the login form goes to another site: ${goal}`
          : "the login form goes to no web address",
      );
    }
    const before = entry.login?.origin === origin ? entry.login.user : null;
    const fill = await askVault({ origin, user: user ?? before, wants });
    entry.login = { origin, user: fill.user };
    for (const part of ["password", "code"]) {
      if (fill[part]) {
        keepSecret(fill[part], siteOf(origin));
      }
    }
    requireOn();
    record.effect = "login";
    Object.assign(entry, { sentLogin: false, isLeaving: false });
    // A script can send the form without an event that page.js would see.
    const noteLeaving = () => {
      entry.isLeaving = true;
    };
    browser.webRequest.onBeforeRequest.addListener(noteLeaving, {
      urls: ["<all_urls>"],
      types: ["main_frame"],
      tabId,
    });
    const { result } = await callPage(
      opened,
      "fillLogin",
      { ...fill, to, wants },
      documentId,
    ).finally(() => browser.webRequest?.onBeforeRequest.removeListener(noteLeaving));
    const { sentLogin, isLeaving } = entry;
    if (result === null && !sentLogin && !isLeaving) {
      const error =
        "the page was left as the login was filled in, and may have sent it " +
        "by itself: read the page before trying again";
      throw Object.assign(new Error(error), { isUnclear: true });
    }
    const names = { user: "user name", password: "password", code: "code" };
    const what = wants.map((part) => names[part]).join(" and ");
    const sent =
      result?.byItself || !sentLogin
        ? "; the page itself then submitted the form or went on, so tabctl did " +
          "not send it: read the page to see whether it went through"
        : " and sent the form, once";
    const done = `filled in the saved ${what} of ${fill.user}${sent}`;
    record.said = done;
    return {
      changed: result?.changed ?? true,
      ...(await stateAfter(tabId, done)),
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
