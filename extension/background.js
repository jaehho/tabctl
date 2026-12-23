// tabctl's background: holds a port to the native host (`tabctl
// native-host`, src/tabctl/host.py) and answers each request it relays
// from the command line with one reply, {id, ok, result | error}. It
// also tells the host when a tab's address changes, {event: "url",
// tabId}, so the host can put the tab in its rule's group.
"use strict";

const HOST = "dev.jaeho.tabctl";
const RETRY_MS = { first: 1000, max: 60000 };

let retryMs = RETRY_MS.first;
let port = null;
// The signed channel (channel.js) of the port, once the host has said hello.
let channel = null;
// Signing takes a moment, and what is sent and what comes keep their order.
let sending = Promise.resolve();
let receiving = Promise.resolve();

function connect() {
  const native = browser.runtime.connectNative(HOST);
  port = native;
  native.onMessage.addListener((message) => {
    receiving = receiving
      .then(() => receive(native, message))
      .catch((error) => console.warn("tabctl: message:", error.message));
  });
  native.onDisconnect.addListener((gone) => {
    console.warn("tabctl: host gone:", gone.error?.message ?? "closed");
    if (port === native) {
      port = null;
      channel = null;
      loseHost(); // agents.js
    }
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MS.max);
  });
}

// Whether there was a host to tell. isSigned is for what concerns agents.
function tellHost(message, { isSigned = false } = {}) {
  const [to, by] = [port, channel];
  if (!to || (isSigned && !by)) {
    return false;
  }
  sending = sending
    .then(async () => to.postMessage(isSigned ? await by.seal(message) : message))
    .catch((error) => console.warn("tabctl: cannot tell the host:", error.message));
  return true;
}

// Firefox reports a tab that open has just made at about:blank until
// its page arrives; until then this holds, by tab id, the address the
// tab was opened at, so the next open or goto finds it. A load that
// ends without a page (a 204, a stopped load) ends it too.
const opening = new Map();
// The #fragment a later open or goto asked of such a tab, by tab id, as
// {page, hash, loadReplace}: loading it before the page arrives would
// start the load again, so it waits for the page to finish loading, and
// is dropped if the tab has gone to another page (origin and path: a
// page may rewrite its query as it loads, as marimo does).
const jumps = new Map();

browser.tabs.onUpdated.addListener(
  (tabId, { url, status }, tab) => {
    if (url !== undefined && url !== "about:blank") {
      opening.delete(tabId);
    }
    if (status === "complete") {
      opening.delete(tabId);
      const jump = jumps.get(tabId);
      jumps.delete(tabId);
      if (jump && tab.url !== "about:blank" && pageOf(tab.url) === jump.page) {
        const address = new URL(tab.url);
        address.hash = jump.hash;
        browser.tabs
          .update(tabId, { url: address.href, loadReplace: jump.loadReplace })
          .catch((error) => console.warn("tabctl: cannot jump:", error.message));
      }
    }
    if (url === undefined) {
      return;
    }
    tellHost({ event: "url", tabId });
  },
  { properties: ["url", "status"] },
);
browser.tabs.onRemoved.addListener((tabId) => {
  opening.delete(tabId);
  jumps.delete(tabId);
});

// windows.create answers once its window is up, by when a quick page
// may already be there.
function rememberOpening(tab, url) {
  if (tab.url === "about:blank") {
    opening.set(tab.id, new URL(url).href);
  }
}

function pageOf(url) {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

// The address tab shows, or is about to show when open made it.
function addressOf(tab) {
  return tab.url === "about:blank" ? (opening.get(tab.id) ?? tab.url) : tab.url;
}

// Settles once the message is known and in hand, not when it is answered.
async function receive(from, message) {
  if (from !== port) {
    return;
  }
  if (message.hello !== undefined) {
    retryMs = RETRY_MS.first;
    if (!channel && message.key) {
      channel = makeChannel(message.key);
      tellHost({ event: "hello" }, { isSigned: true });
    }
    return;
  }
  if (message.sealed === undefined) {
    answer(message);
    return;
  }
  const known = await channel?.unseal(message);
  if (!known) {
    console.warn("tabctl: a message that is not the host's");
  } else if (known.cmd) {
    answerPage(known);
  } else {
    const fill = known.fill && (await channel.reveal(known.fill));
    heedHost({ ...known, fill }); // agents.js
  }
}

async function answerPage({ id, cmd, args }) {
  if (cmd === "page-part") {
    // Part of a file on its way here; the upload itself is recorded.
    let error;
    try {
      takePart(args);
    } catch (problem) {
      error = String(problem.message ?? problem);
    }
    tellHost({ id, ok: !error, error, result: null, log: null }, { isSigned: true });
    return;
  }
  // agents.js
  const reply = Object.hasOwn(PAGE_HANDLERS, cmd)
    ? await recorded(id, cmd.replace("page-", ""), PAGE_HANDLERS[cmd], args ?? {})
    : { error: `unknown command: ${cmd}` };
  tellHost({ id, ok: reply.error === undefined, ...reply }, { isSigned: true });
}

async function answer({ id, cmd, args }) {
  try {
    const handler = Object.hasOwn(HANDLERS, cmd) ? HANDLERS[cmd] : null;
    if (!handler) {
      // A host that knows of `tabctl page` signs what it asks for it.
      throw new Error(
        cmd.startsWith("page-")
          ? "tabctl's native host is older than the extension: it is a new " +
              "one once Firefox has been restarted"
          : `unknown command: ${cmd}`,
      );
    }
    const result = await handler(args ?? {});
    tellHost({ id, ok: true, result });
  } catch (error) {
    tellHost({ id, ok: false, error: String(error.message ?? error) });
  }
}

const HANDLERS = {
  list: listAll,
  open: oneAtATime(openUrl),
  goto: oneAtATime(gotoUrl),
  group: groupTabs,
  ungroup: ({ tabIds }) => browser.tabs.ungroup(tabIds).then(() => null),
  close: ({ tabIds }) => browser.tabs.remove(tabIds).then(() => null),
  "edit-group": ({ groupId, ...properties }) =>
    browser.tabGroups.update(groupId, defined(properties)).then(describeGroup),
};

// How long a oneAtATime call may hold up the next one: under the host's
// reply timeout (REPLY_TIMEOUT_S, 4 s, in src/tabctl/host.py), so a call
// that never settles delays each later one by this much in turn instead
// of holding them all up.
const QUEUE_WAIT_MS = 3000;

// handler, run after every earlier call of a oneAtATime handler has
// settled: an open looks for its tab before it makes one, so two opens
// at once would otherwise each find none and make a tab or a window.
let queue = Promise.resolve();
function oneAtATime(handler) {
  return (args) => {
    const run = queue.then(() => handler(args));
    queue = queue.then(() =>
      Promise.race([
        run.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, QUEUE_WAIT_MS)),
      ]),
    );
    return run;
  };
}

async function listAll() {
  const [windows, groups, tabs] = await Promise.all([
    browser.windows.getAll({ windowTypes: ["normal"] }),
    browser.tabGroups.query({}),
    browser.tabs.query({}),
  ]);
  return {
    windows: windows.map((w) => ({
      id: w.id,
      focused: w.focused,
      incognito: w.incognito,
      title: w.title ?? "",
    })),
    groups: groups.map(describeGroup),
    tabs: tabs.map(describeTab),
  };
}

// The tab showing url, sent to url's #fragment and brought forward, or
// a new one in the window focused last. newTab skips the search. With
// perOrigin a new tab goes instead to the window already showing url's
// origin, else to a new window, and the tab's window gets a title that
// starts with the origin's host, so a window manager can tell such
// windows apart; titlePreface is that start, null without perOrigin or
// for a URL with no origin of its own (file:, about:, data:).
async function openUrl({
  url,
  matchParams = [],
  newTab = false,
  perOrigin = false,
}) {
  const origin = perOrigin ? originOf(url) : null;
  const found = newTab ? undefined : await findTab(url, matchParams);
  const opened = found
    ? await bringForward(found, url)
    : await openTab(url, origin);
  if (origin === null) {
    return { ...opened, titlePreface: null };
  }
  const titlePreface = `${origin.host} — `;
  await browser.windows.update(opened.tab.windowId, { titlePreface });
  return { ...opened, titlePreface };
}

async function bringForward(found, url) {
  let address;
  try {
    address = await jumpTo(found, url, { loadReplace: false });
  } finally {
    // Firefox refuses an extension's load of a file: or about:
    // address; the tab still comes forward.
    await browser.tabs.update(found.id, { active: true });
    await browser.windows.update(found.windowId, { focused: true });
  }
  return { tab: describeTab({ ...found, url: address }), created: false };
}

// A new tab at url, in the window showing origin when origin is given,
// else in the window focused last; in a new window when there is no
// such window.
async function openTab(url, origin) {
  const windowId =
    origin === null ? await lastFocusedWindow() : await windowShowing(origin);
  if (windowId === undefined) {
    const made = await browser.windows.create({ url });
    rememberOpening(made.tabs[0], url);
    return { tab: describeTab(made.tabs[0]), created: true };
  }
  const tab = await browser.tabs.create({ url, windowId });
  rememberOpening(tab, url);
  await browser.windows.update(windowId, { focused: true });
  return { tab: describeTab(tab), created: true };
}

async function lastFocusedWindow() {
  const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
  if (windows.length === 0) {
    return undefined;
  }
  const last = await browser.windows.getLastFocused({
    windowTypes: ["normal"],
  });
  return last.id;
}

// The window of the tab used last among those showing a page of
// origin; undefined when no tab does.
async function windowShowing(origin) {
  const tabs = await browser.tabs.query({ windowType: "normal" });
  const latest = tabs
    .filter((tab) => samePage(addressOf(tab))?.origin === origin.origin)
    .reduce(
      (best, tab) =>
        best === undefined || tab.lastAccessed > best.lastAccessed
          ? tab
          : best,
      undefined,
    );
  return latest?.windowId;
}

// url's origin and host with a loopback host written 127.0.0.1; null
// when url has no origin of its own.
function originOf(url) {
  const page = samePage(url);
  if (page === null) {
    throw new Error(`not a URL: ${url}`);
  }
  return page.origin === "null"
    ? null
    : { origin: page.origin, host: page.host };
}

// The tab showing url, sent to url's #fragment in place of its current
// history entry, and neither made active nor focused, since it follows
// the user's work elsewhere; tab is null when no tab shows url.
async function gotoUrl({ url, matchParams = [] }) {
  const found = await findTab(url, matchParams);
  if (!found) {
    return { tab: null };
  }
  const address = await jumpTo(found, url, { loadReplace: true });
  return { tab: describeTab({ ...found, url: address }) };
}

// The first tab showing url. With matchParams, a tab matches on the
// origin, the path and those query parameters, so a page that rewrites
// the rest of its address is still found; without, on the whole
// address. Either way the #fragment does not count, and localhost is
// 127.0.0.1.
async function findTab(url, matchParams) {
  const want = samePage(url);
  if (want === null) {
    throw new Error(`not a URL: ${url}`);
  }
  const same = (address) => {
    const have = samePage(address);
    if (have === null) {
      return false;
    }
    if (matchParams.length === 0) {
      return have.href === want.href;
    }
    return (
      have.origin === want.origin &&
      have.pathname === want.pathname &&
      matchParams.every(
        (key) => have.searchParams.get(key) === want.searchParams.get(key),
      )
    );
  };
  const found = (await browser.tabs.query({})).find((tab) =>
    same(addressOf(tab)),
  );
  return found && { ...found, url: addressOf(found), loading: opening.has(found.id) };
}

// Loads tab's own address with url's #fragment and returns the address
// tab is at. Firefox reloads a page for any load that changes more than
// the fragment, so url as given (other query parameters, localhost for
// 127.0.0.1) could reload it, and so could dropping its fragment: when
// url has none the tab is left alone. The same fragment again does not
// reload; it scrolls back to it. A tab open made that is still loading
// gets the fragment once its page has loaded (see jumps).
async function jumpTo(tab, url, { loadReplace }) {
  const { hash } = new URL(url);
  if (hash === "") {
    return tab.url;
  }
  const address = new URL(tab.url);
  address.hash = hash;
  if (tab.loading) {
    jumps.set(tab.id, { page: pageOf(tab.url), hash, loadReplace });
    return address.href;
  }
  await browser.tabs.update(tab.id, { url: address.href, loadReplace });
  return address.href;
}

// Into groupId, or a new group with these properties in windowId, by
// default the first tab's window (Firefox's default is the window
// focused last, which would carry the tabs off to it).
async function groupTabs({ tabIds, groupId, windowId, ...properties }) {
  const ids = [tabIds].flat();
  const options =
    groupId === undefined
      ? {
          tabIds: ids,
          createProperties: {
            windowId: windowId ?? (await browser.tabs.get(ids[0])).windowId,
          },
        }
      : { tabIds: ids, groupId };
  const id = await browser.tabs.group(options);
  const looks = defined(properties);
  const group =
    Object.keys(looks).length > 0
      ? await browser.tabGroups.update(id, looks)
      : await browser.tabGroups.get(id);
  return describeGroup(group);
}

function describeTab(t) {
  // agents.js
  const { url = "", title = "" } = withoutSecrets(
    { url: t.url, title: t.title },
    t.url,
  );
  return {
    id: t.id,
    windowId: t.windowId,
    index: t.index,
    groupId: t.groupId ?? -1,
    url,
    title,
    active: t.active,
    pinned: t.pinned,
    lastAccessed: t.lastAccessed ?? 0,
  };
}

function describeGroup(g) {
  return {
    id: g.id,
    windowId: g.windowId,
    title: g.title ?? "",
    color: g.color,
    collapsed: g.collapsed,
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

// address as a URL less its #fragment, with a loopback host written
// 127.0.0.1; null when it is no URL.
function samePage(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (LOOPBACK.has(url.hostname)) {
    url.hostname = "127.0.0.1";
  }
  url.hash = "";
  return url;
}

function defined(object) {
  return Object.fromEntries(
    Object.entries(object).filter(([, value]) => value != null),
  );
}

connect();
