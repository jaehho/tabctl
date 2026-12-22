// The tabs handed over to agents, and everything `tabctl page` may do in
// them. Only a click on the toolbar button (or its shortcut) puts a tab
// in `handed`: no message from the command line does, and none may, since
// the agent is the one who sends them.
"use strict";

// The group that marks a handed-over tab. The title is one a person would
// not give a group of their own, because every group with it that holds no
// handed-over tab is dissolved (see putOutStrays).
const MARK = { title: "🤖 agent", color: "red" };

// Below the host's REPLY_TIMEOUT_S (4 s, src/tabctl/host.py), so a page
// that does not answer is reported as such.
const PAGE_TIMEOUT_MS = 3000;
// Longer than an action watches the page for a change (page.js, NOTICE_MS).
const LEAVE_GRACE_MS = 1000;
// How long an Allow in the panel waits for the one in Firefox's prompt.
const ALLOW_MS = 60000;

// By tab id: {
//   origins: Set of the origins allowed in this tab,
//   markId: its mark group's id, undefined until the group is made,
//   home: {groupId, pinned}, where take-back returns the tab to,
//   nextRef: the number of the next element reference; it only grows, so
//     a reference from an earlier page never names an element of a later one,
//   seen: the fingerprint of the page as last read,
//   question: what waits for the user's answer, or null; allowedAt is when
//     they pressed Allow on it, and untold is set while the command line
//     has not heard yet that an earlier Allow has led to it,
//   acting: whether an action is running,
//   note: what the page tried by itself after the last action, and that it
//     was stopped, or null,
//   answer: {id, allowed, result} for the question answered last, or null;
//     running while what they allowed is still being done }
const handed = new Map();
let lastQuestionId = 0;

// The tab that a tabctl command brought to the front last: {tabId, at}.
let shown = null;
let commandsRunning = 0;
let lastCommandAt = 0;
const SHOWN_MS = 2000;

// background.js calls this for each command that may show another tab, and
// what it returns when the command is over: many at once wait their turn.
function noteCommand() {
  commandsRunning += 1;
  return () => {
    commandsRunning -= 1;
    lastCommandAt = Date.now();
  };
}

const isShowing = () =>
  commandsRunning > 0 || Date.now() - lastCommandAt < SHOWN_MS;

function noteShown(tabId) {
  shown = { tabId, at: Date.now() };
}

// A tab that was active in its window already comes forward with that.
browser.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId !== -1 && isShowing()) {
    const [tab] = await browser.tabs.query({ active: true, windowId });
    if (tab) {
      noteShown(tab.id);
    }
  }
});

let handedClosedAt = 0;

browser.tabs.onActivated.addListener(({ tabId }) => {
  if (isShowing() || Date.now() - handedClosedAt < SHOWN_MS) {
    noteShown(tabId);
  }
});

// --- Handing over and taking back ---

browser.action.onClicked.addListener((tab) => {
  if (handed.has(tab.id)) {
    takeBack(tab.id);
  } else if (tab.id === shown?.tabId && Date.now() - shown.at < SHOWN_MS) {
    // The click was likely meant for the tab that was here before.
    browser.action.setBadgeText({ tabId: tab.id, text: "!" });
    browser.action.setTitle({
      tabId: tab.id,
      title: "tabctl has only just shown this tab: click again to hand it over",
    });
  } else {
    handOver(tab);
  }
});

async function handOver(tab) {
  const origin = siteOf(tab.url);
  if (origin === null) {
    browser.action.setBadgeText({ tabId: tab.id, text: "no" });
    browser.action.setTitle({
      tabId: tab.id,
      title: "tabctl can only hand over http and https pages",
    });
    return;
  }
  // The permission this asks for must not complete an Allow given for
  // another tab.
  disarm();
  // Firefox takes the request only while it handles the click, so nothing
  // may be awaited before it.
  if (!(await browser.permissions.request(accessTo(origin)))) {
    return;
  }
  // The tab may have been handed over or changed while Firefox asked.
  const now = await browser.tabs.get(tab.id);
  if (handed.has(tab.id)) {
    return;
  }
  const entry = {
    origins: new Set([origin]),
    markId: undefined,
    home: { groupId: now.groupId ?? -1, pinned: now.pinned },
    nextRef: 1,
    seen: null,
    question: null,
    acting: false,
    note: null,
    answer: null,
  };
  handed.set(tab.id, entry);
  await listenInFrames();
  try {
    if (now.pinned) {
      await browser.tabs.update(tab.id, { pinned: false });
    }
    entry.markId = await browser.tabs.group({
      tabIds: [tab.id],
      createProperties: { windowId: now.windowId },
    });
    await browser.tabGroups.update(entry.markId, MARK);
  } catch (error) {
    // Without its mark a tab must not stay handed over.
    console.warn("tabctl: cannot mark the tab:", error.message);
    await takeBack(tab.id);
    return;
  }
  lookAgain(tab.id, now.url);
}

// restore is false when the tab left its mark's group: whoever moved it
// has already put it where it belongs.
async function takeBack(tabId, { restore = true } = {}) {
  const entry = handed.get(tabId);
  if (!entry) {
    return;
  }
  handed.delete(tabId);
  showState(tabId);
  listenInFrames();
  // What page.js still stops in the page is the user's business again.
  browser.scripting
    .executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => globalThis.tabctlPage?.release(),
    })
    .catch(() => {});
  if (!restore) {
    // `tabctl ungroup` does this too. A click on the button that was to
    // take the tab back must not hand it over again.
    noteShown(tabId);
    return;
  }
  const { groupId, pinned } = entry.home;
  try {
    if (groupId !== -1) {
      await browser.tabs.group({ tabIds: [tabId], groupId });
      return;
    }
  } catch {
    // Its old group is gone; ungrouping is all that is left to do.
  }
  try {
    await browser.tabs.ungroup([tabId]);
    if (pinned) {
      await browser.tabs.update(tabId, { pinned: true });
    }
  } catch (error) {
    console.warn("tabctl: cannot unmark the tab:", error.message);
  }
}

browser.tabs.onRemoved.addListener(async (tabId, { windowId }) => {
  if (!handed.delete(tabId)) {
    return;
  }
  listenInFrames();
  // Its page may have closed it just as the user was to take it back. The
  // next tab comes forward before this event or after it.
  handedClosedAt = Date.now();
  const [tab] = await browser.tabs
    .query({ active: true, windowId })
    .catch(() => []);
  if (tab) {
    noteShown(tab.id);
  }
});

// Firefox puts an update off until this reloads. The functions that page.js
// has put in a page's place would stop working with the old version.
browser.runtime.onUpdateAvailable.addListener(async () => {
  await Promise.all([...handed.keys()].map((tabId) => takeBack(tabId)));
  // A page that shows a dialog does not answer, so this waits for none.
  setTimeout(() => browser.runtime.reload(), 1000);
});

// Has frames.js run in new frames of the sites that agents work on, and
// nowhere once no tab is handed over.
async function listenInFrames() {
  const origins = [...handed.values()].flatMap((entry) => [...entry.origins]);
  const matches = [...new Set(origins.flatMap((o) => accessTo(o).origins))];
  const { scripting } = browser;
  try {
    const [known] = await scripting.getRegisteredContentScripts();
    if (matches.length === 0) {
      await (known && scripting.unregisterContentScripts());
      return;
    }
    const script = {
      id: "frames",
      js: ["frames.js"],
      matches,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: "document_start",
      persistAcrossSessions: false,
    };
    await (known
      ? scripting.updateContentScripts([script])
      : scripting.registerContentScripts([script]));
  } catch (error) {
    console.warn("tabctl: cannot listen in new frames:", error.message);
  }
}
// A tab dragged to a window of its own leaves its group without an update.
browser.tabs.onAttached.addListener((tabId) => {
  if (handed.has(tabId)) {
    markedTab(tabId).catch(() => {});
  }
});

browser.tabs.onUpdated.addListener(
  (tabId, change, tab) => {
    const entry = handed.get(tabId);
    if (change.groupId !== undefined) {
      if (entry?.markId !== undefined && change.groupId !== entry.markId) {
        takeBack(tabId, { restore: false });
        return;
      }
      putOutStrays();
    }
    if (entry && (change.url !== undefined || change.status !== undefined)) {
      lookAgain(tabId, tab.url);
    }
  },
  { properties: ["groupId", "status", "url"] },
);
browser.tabs.onCreated.addListener(() => putOutStrays());
browser.tabGroups.onCreated.addListener(() => putOutStrays());
browser.tabGroups.onUpdated.addListener((group) => {
  if (isMark(group.id) && group.title !== MARK.title) {
    browser.tabGroups.update(group.id, MARK).catch(() => {});
  }
  putOutStrays();
});

// The tab, once it is sure that it carries its mark; a tab that has lost
// it is taken back. Every use of a hand-over goes through here, so one
// that Firefox did not report ends all the same.
async function markedTab(tabId) {
  const tab = await browser.tabs.get(tabId);
  const entry = handed.get(tabId);
  if (entry?.markId !== undefined && tab.groupId === entry.markId) {
    return tab;
  }
  if (entry?.markId !== undefined) {
    await takeBack(tabId, { restore: false });
  }
  throw new Error(
    `tab ${tabId} is not handed over: the user does that with tabctl's ` +
      "button in Firefox's toolbar",
  );
}

// Takes every tab that is not handed over out of the groups that say it
// is: a tab opened from a handed-over one joins its group, a restarted
// Firefox restores the groups but not the hand-overs, and `tabctl group`
// can move a tab into one or make one by that title.
async function putOutStrays() {
  const owners = new Map(
    [...handed].map(([tabId, entry]) => [entry.markId, tabId]),
  );
  const [groups, tabs] = await Promise.all([
    browser.tabGroups.query({}),
    browser.tabs.query({}),
  ]);
  const marks = new Set(
    groups
      .filter((g) => owners.has(g.id) || g.title === MARK.title)
      .map((g) => g.id),
  );
  const strays = tabs
    .filter((t) => marks.has(t.groupId) && !isMarkedOwner(t))
    .map((t) => t.id);
  if (strays.length > 0) {
    await browser.tabs.ungroup(strays).catch(() => {});
  }
}

// Read from `handed` at the time of the call, not from before a query: a
// hand-over may have finished in between.
function isMarkedOwner(tab) {
  return handed.get(tab.id)?.markId === tab.groupId;
}

function isMark(groupId) {
  return [...handed.values()].some((entry) => entry.markId === groupId);
}

// --- Sites and questions ---

// The origin of an http or https address, else null.
function siteOf(url) {
  try {
    const { origin, protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? origin : null;
  } catch {
    return null;
  }
}

// What Firefox is asked for to let an agent into origin. Its site
// permissions know no ports; `origins` of each hand-over does.
function accessTo(origin) {
  const { protocol, hostname } = new URL(origin);
  return {
    origins: [`${protocol}//${hostname}/*`],
    data_collection: ["websiteContent"],
  };
}

async function mayEnter(entry, origin) {
  return (
    origin !== null &&
    entry.origins.has(origin) &&
    (await browser.permissions.contains(accessTo(origin)))
  );
}

// Settles which question the tab's address raises: a site the user has
// not allowed in this tab raises one, and a new page ends one about an
// element of the page before.
async function lookAgain(tabId, url) {
  const entry = handed.get(tabId);
  if (!entry) {
    return;
  }
  const origin = siteOf(url);
  if (await mayEnter(entry, origin)) {
    const { question } = entry;
    const outdated =
      question?.kind === "arrived" ||
      (question?.kind === "act" && question.page !== pageOf(url));
    if (outdated) {
      entry.question = null;
    }
  } else if (origin === null) {
    entry.question = null;
  } else if (entry.question?.origin !== origin) {
    entry.answer = null;
    entry.question = {
      id: ++lastQuestionId,
      kind: "arrived",
      origin,
      text: `work on ${origin}, where this tab has gone`,
    };
  }
  showState(tabId);
}

// Firefox drops a tab's badge, title and popup when it loads another page,
// so this runs again after each load.
function showState(tabId) {
  const entry = handed.get(tabId);
  const question = entry?.question;
  const text = question ? "?" : entry?.note ? "!" : entry ? "on" : null;
  const title = question
    ? question.kind === "arrived"
      ? `This tab has gone to ${question.origin}, where you have not let ` +
        "agents in. Click to let them in or to take the tab back"
      : "An agent asks something about this tab"
    : entry?.note
      ? `After an agent's action ${entry.note}. Click to take this tab back`
      : entry
        ? "Handed over to agents: click to take this tab back"
        : null;
  const popup = question ? `ask.html?tab=${tabId}` : null;
  for (const set of [
    browser.action.setBadgeText({ tabId, text }),
    browser.action.setBadgeBackgroundColor({
      tabId,
      color: question ? "#e66000" : "#c50042",
    }),
    browser.action.setTitle({ tabId, title }),
    browser.action.setPopup({ tabId, popup }),
  ]) {
    // The tab may be gone.
    set?.catch(() => {});
  }
}

// Leaves a question for the user and says so to the command line.
function hold(tabId, entry, question) {
  entry.question = { id: ++lastQuestionId, ...question };
  entry.answer = null;
  showState(tabId);
  return { held: describeQuestion(entry.question) };
}

// The panel (ask.js) asks for the question and brings the answer. Pages
// cannot send messages here, but the extension's own script in a page can,
// and only the panel speaks for the user.
browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.tab && message.what === "is-handed-over") {
    return Promise.resolve(handed.has(sender.tab.id));
  }
  if (sender.tab && message.what === "stopped") {
    const entry = handed.get(sender.tab.id);
    if (entry) {
      entry.note = message.note;
      showState(sender.tab.id);
    }
    return undefined;
  }
  const panel = browser.runtime.getURL("ask.html");
  if (sender.tab || !sender.url?.startsWith(panel)) {
    return undefined;
  }
  const entry = handed.get(message.tabId);
  if (message.what === "take-back") {
    return takeBack(message.tabId);
  }
  const question = entry?.question ?? null;
  if (message.what === "question") {
    return Promise.resolve(
      question && {
        id: question.id,
        text: question.text,
        why: question.why ?? null,
        access: question.origin ? accessTo(question.origin) : null,
      },
    );
  }
  // An answer counts only for the question the panel showed.
  if (question?.id !== message.id) {
    return Promise.resolve(false);
  }
  if (message.what === "refuse") {
    entry.answer = { id: question.id, allowed: false };
    entry.question = null;
    showState(message.tabId);
    return Promise.resolve(true);
  }
  if (message.what === "allow") {
    disarm();
    question.allowedAt = Date.now();
    return settle(message.tabId).then(() => true);
  }
  return undefined;
});

// Firefox's own prompt may close the panel, so the answer to a question
// about a site is finished here once Firefox has given the permission.
browser.permissions.onAdded.addListener(() => {
  for (const tabId of handed.keys()) {
    settle(tabId);
  }
});
browser.permissions.onRemoved.addListener(async () => {
  for (const tabId of handed.keys()) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (tab) {
      lookAgain(tabId, tab.url);
    }
  }
});

// Ends every Allow that still waits for Firefox's permission: the user may
// have refused that, which nothing reports once the panel is closed.
function disarm() {
  for (const { question } of handed.values()) {
    if (question) {
      question.allowedAt = null;
    }
  }
}

// Does what the user has allowed, if Firefox's permission is there too.
async function settle(tabId) {
  const entry = handed.get(tabId);
  const question = entry?.question;
  if (!question?.allowedAt || Date.now() - question.allowedAt > ALLOW_MS) {
    return;
  }
  if (
    question.origin &&
    !(await browser.permissions.contains(accessTo(question.origin)))
  ) {
    return;
  }
  if (!(await markedTab(tabId).catch(() => null))) {
    return;
  }
  if (entry.question !== question) {
    return;
  }
  entry.question = null;
  entry.acting = true;
  entry.answer = { id: question.id, allowed: true, running: true };
  let result = null;
  if (question.origin) {
    entry.origins.add(question.origin);
    await listenInFrames();
  }
  try {
    if (question.kind === "go") {
      await browser.tabs.update(tabId, { url: question.url });
    } else if (question.kind === "act") {
      result = await actInPage(
        tabId,
        entry,
        question.request,
        question.approves,
      );
      // What they allowed led to something else that needs them, or the
      // page has changed so that it is no longer the same.
      if (await askFurther(tabId, entry, question.request, result)) {
        entry.question.untold = true;
        return;
      }
    }
  } catch (error) {
    result = { error: error.message };
  } finally {
    entry.acting = false;
  }
  entry.answer = { id: question.id, allowed: true, result };
  showState(tabId);
}

// --- What `tabctl page` asks for ---

// The tab and its entry: the one named, or the only one handed over.
function handedTab(tabId) {
  if (handed.size === 0) {
    throw new Error(
      "no tab is handed over: the user does that with tabctl's button in " +
        "Firefox's toolbar",
    );
  }
  if (tabId == null) {
    if (handed.size > 1) {
      const ids = [...handed.keys()].join(", ");
      throw new Error(`several tabs are handed over (${ids}): give --tab ID`);
    }
    [tabId] = handed.keys();
  }
  const entry = handed.get(tabId);
  if (!entry) {
    throw new Error(
      `tab ${tabId} is not handed over: the user does that with tabctl's ` +
        "button in Firefox's toolbar",
    );
  }
  return [tabId, entry];
}

function describeQuestion({ id, text, why = null }) {
  return { id, text, why };
}

async function stateOf(tabId, entry) {
  const tab = await markedTab(tabId);
  const { question, answer } = entry;
  return {
    tabId,
    url: tab.url,
    title: tab.title ?? "",
    loading: tab.status === "loading",
    access: await mayEnter(entry, siteOf(tab.url)),
    question: question && describeQuestion(question),
    note: entry.note,
    answer,
  };
}

// Runs one of page.js's functions in the tab's top document and returns
// its result; null when the page was unloaded before it had one.
async function callPage(tabId, entry, name, args) {
  const tab = await markedTab(tabId);
  const origin = siteOf(tab.url);
  if (!(await mayEnter(entry, origin))) {
    await lookAgain(tabId, tab.url);
    throw new Error(
      origin === null
        ? `the tab shows ${tab.url}, which tabctl cannot enter`
        : `the user has not allowed ${origin} in this tab: tabctl's button ` +
            "in Firefox's toolbar asks them",
    );
  }
  const target = { tabId };
  const run = async () => {
    await browser.scripting
      .executeScript({ target, files: ["page.js"], injectImmediately: true })
      .catch((error) => {
        // The access to its site was checked above.
        const isClosed = /Missing host permission/.test(error.message);
        throw isClosed
          ? new Error(
              "Firefox lets no extension into this kind of page (a PDF, " +
                "JSON or an error page)",
            )
          : error;
      });
    // A page that is unloaded meanwhile makes this fail.
    const [done] = await browser.scripting
      .executeScript({
        target,
        injectImmediately: true,
        args: [origin, name, { ...args, nextRef: entry.nextRef }],
        // The tab may have gone to another site since the check above, one
        // Firefox lets the extension into for the sake of another tab.
        func: (allowed, call, given) =>
          location.origin === allowed && globalThis.tabctlPage
            ? tabctlPage[call](given)
            : { error: "the page has just changed: read it again" },
      })
      .catch(() => [null]);
    return done?.result ?? null;
  };
  const result = await unlessLeft(tabId, withTimeout(run(), name));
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
              (name === "act"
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

async function readPage({ tabId: asked, controls = false }) {
  const [tabId, entry] = handedTab(asked);
  const page = await callPage(tabId, entry, "read", { controls });
  if (page === null) {
    throw new Error("the page changed while it was read: read it again");
  }
  entry.seen = page.fingerprint;
  const { lines } = page;
  return { ...(await stateOf(tabId, entry)), lines };
}

// Whether the page differs from the one last read, and whether it holds
// `text`: what `tabctl page wait` asks for again and again.
async function checkPage({ tabId: asked, text = null, answer = false }) {
  const [tabId, entry] = handedTab(asked);
  const state = await stateOf(tabId, entry);
  if (answer && entry.question?.untold) {
    entry.question.untold = false;
    return { ...state, further: true };
  }
  // Reading a long page holds it up, and an answer is not in the page.
  if (!state.access || answer) {
    return state;
  }
  // A page that is just being replaced fails; the next call finds the new
  // one.
  let page = null;
  let problem = null;
  try {
    page = await callPage(tabId, entry, "check", { text });
  } catch (error) {
    problem = error.message;
  }
  return {
    ...state,
    problem,
    fingerprint: page?.fingerprint ?? null,
    changed: page !== null && page.fingerprint !== entry.seen,
    found: page?.found ?? false,
  };
}

async function actOnPage({ tabId: asked, ...request }) {
  const [tabId, entry] = handedTab(asked);
  if (entry.question?.kind === "act" || entry.question?.kind === "go") {
    throw new Error(
      `the tab waits for the user to answer: ${entry.question.text} ` +
        "(`tabctl page cancel` withdraws the question)",
    );
  }
  // Until this one is over and its question asked, so that no other can
  // come between the two.
  if (entry.acting) {
    throw new Error("another action is still running in this tab");
  }
  entry.acting = true;
  const noted = entry.note;
  entry.note = null;
  try {
    const result = await actInPage(tabId, entry, request);
    if (entry.note !== noted) {
      showState(tabId);
    }
    return (
      (await askFurther(tabId, entry, request, result)) ?? {
        ...result,
        ...(await stateOf(tabId, entry)),
      }
    );
  } finally {
    entry.acting = false;
  }
}

// Asks the user when an action's result says that it needs them; null when
// it does not.
async function askFurther(tabId, entry, request, result) {
  if (result.leavesTo) {
    return askToGo(tabId, entry, result.leavesTo);
  }
  if (!result.held) {
    return null;
  }
  const { url } = await browser.tabs.get(tabId);
  return hold(tabId, entry, {
    kind: "act",
    text: `${result.held} (on ${siteOf(url)})`,
    why: result.why,
    page: pageOf(url),
    approves: result.held,
    request: result.submit
      ? { kind: "resume", submit: result.submit }
      : { ...request, ref: result.ref ?? request.ref },
  });
}

// approved is what the user has allowed, in the words the panel showed.
// It is set here, after the request's own fields: the request comes from
// the command line, which must not be able to approve itself.
async function actInPage(tabId, entry, request, approved = null) {
  const result = await callPage(tabId, entry, "act", {
    ...request,
    allowed: [...entry.origins],
    approved,
  });
  entry.note = result?.note ?? entry.note;
  // Only a page that was unloaded gives no result, so the act was done.
  const { kind, key = "", ref = "" } = request;
  const what = approved ?? `${kind} ${key || ref}`;
  const done = `did: ${what}, and the tab left the page`;
  return result ?? { done, changed: true };
}

function askToGo(tabId, entry, url) {
  const origin = siteOf(url);
  return hold(tabId, entry, {
    kind: "go",
    origin,
    url,
    text: `go to ${origin}`,
    why: url,
  });
}

async function goTo({ tabId: asked, url }) {
  const [tabId, entry] = handedTab(asked);
  await markedTab(tabId);
  const origin = siteOf(url);
  if (origin === null) {
    throw new Error(`not an http or https address: ${url}`);
  }
  if (!(await mayEnter(entry, origin))) {
    return askToGo(tabId, entry, new URL(url).href);
  }
  if (entry.question?.kind !== "arrived") {
    entry.question = null;
  }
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
  // The page stays, so what its script then does is watched as an act's is.
  const at = (await browser.tabs.get(tabId)).url;
  if (url.includes("#") && at.split("#")[0] === new URL(url).href.split("#")[0]) {
    return actOnPage({ tabId, kind: "go", url: new URL(url).href });
  }
  entry.note = null;
  await browser.tabs.update(tabId, { url });
  return { ...(await stateOf(tabId, entry)), from: at, asked: new URL(url).href };
}

async function cancelQuestion({ tabId: asked }) {
  const [tabId, entry] = handedTab(asked);
  const withdrawn = entry.question && describeQuestion(entry.question);
  entry.question = null;
  const { url } = await browser.tabs.get(tabId);
  await lookAgain(tabId, url);
  return { ...(await stateOf(tabId, entry)), withdrawn };
}

const PAGE_HANDLERS = {
  "page-list": () =>
    Promise.all(
      [...handed].map(([tabId, entry]) =>
        stateOf(tabId, entry).catch(() => null),
      ),
    ).then((states) => states.filter(Boolean)),
  "page-read": readPage,
  "page-check": checkPage,
  "page-act": actOnPage,
  "page-go": goTo,
  "page-cancel": cancelQuestion,
};

putOutStrays();
