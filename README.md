# tabctl

List, focus, open, close and group Firefox tabs from the command line, sort tabs into tab groups by rules, and close duplicate tabs or tabs you have not used for a while.

It also lets an AI agent, such as Claude Code, read, click and type in the tabs you hand over to it, and in no others: see [Tabs handed over to agents](#tabs-handed-over-to-agents).

A Firefox extension keeps a connection open to a small native host, and the `tabctl` command reaches the host over a Unix socket. The extension carries out each request with Firefox's `tabs` and `tabGroups` APIs, so it works on the Firefox you have open, with its real tab groups.

## Install

Needs Firefox 140 or later (147 for agents to click and type) and Python 3.11 or later, with nothing beyond the standard library.

```sh
make install   # tabctl and tabctl-native-host in ~/.local/bin, and Firefox's native host manifest
```

Then, once, install the extension: download `tabctl-X.Y.Z.xpi` from the [latest release](https://github.com/jaehho/tabctl/releases/latest), open about:addons in Firefox, choose Install Add-on From File… in the gear menu and pick it. Mozilla signs it, so any Firefox takes it, and Firefox updates it by itself from then on: it checks `updates.json` in this repository once a day (about:addons, gear menu, Check for Updates does it now). `make install` writes `~/.mozilla/native-messaging-hosts/dev.jaeho.tabctl.json`, which tells Firefox where `tabctl-native-host` is; Firefox reads it from there even when its profiles live under `~/.config/mozilla`.

`tabctl` runs this checkout as it is, so a `git pull` or a merge takes effect at the next call. `TABCTL_SRC` points it at another tree.

## Usage

```sh
tabctl ls                                  # windows, groups and tabs, with tab and group ids
tabctl open URL                            # bring forward the tab showing URL, or open it in a new tab
tabctl open URL --match-param file         # ... matching on origin, path and the `file` query parameter
tabctl open URL --new                      # always a new tab
tabctl open URL --window-per-origin        # a new tab goes to the window of URL's origin, else a new window
tabctl goto URL#cell-3 --match-param file  # send the tab showing URL to #cell-3, leaving it in the background
tabctl group 12 14 --title docs --color green
tabctl group 15 --into 1795208833552005    # into an existing group
tabctl ungroup 12 14
tabctl edit-group 1795208833552005 --collapsed
tabctl close 12 14
tabctl close --older-than 7d --dry-run     # which tabs you have not used for a week
tabctl close --older-than 7d
tabctl dedupe --dry-run                    # which duplicate tabs it would close
tabctl dedupe
tabctl apply --dry-run                     # what the rules file would change
tabctl apply
tabctl --instance marimo ls                # the Firefox started with TABCTL_INSTANCE=marimo
```

Colors are blue, cyan, grey, green, orange, pink, purple, red and yellow. Every command takes `--json` and prints Firefox's own records: tabs have `id`, `windowId`, `index`, `groupId` (-1 when in no group), `url`, `title`, `active`, `pinned` and `lastAccessed` (ms since the epoch); groups have `id`, `windowId`, `title`, `color` and `collapsed`; windows have `id`, `focused`, `incognito` and `title`. For example, to group every GitHub tab:

```sh
tabctl ls --json | jq '.tabs[] | select(.url | startswith("https://github.com/")) | .id' | xargs tabctl group --title github --color purple
```

`open` without `--match-param` matches a tab on its whole address. With it, a page that rewrites the rest of its address is still found: a marimo notebook is the same notebook whatever its other query parameters. Either way the `#fragment` does not count, and `localhost` and `127.0.0.1` are the same host.

Firefox reports a tab at `about:blank` until its page arrives. For `open`, `goto` and `--window-per-origin`, a tab that `open` has just made counts as showing its URL until then, or until its load ends without one (`ls`, `dedupe` and the rules still see `about:blank`), and a `#fragment` asked of it waits for the page to load rather than starting the load again. The extension also handles one `open` or `goto` at a time (one that takes over 3 s lets the next start), so two `open`s of one URL a moment apart or at once make one tab, and with `--window-per-origin` two of a new origin make one window.

When URL has a `#fragment`, the tab `open` finds goes there too: it loads its own address with that fragment, so the page scrolls to it without a reload (a page that routes on `hashchange` gets one when the fragment differs from the tab's), and the tab keeps its own query parameters. Firefox would reload the page for any other change of address, so without a fragment the tab's address stays as it is. Firefox does not let an extension load a `file:` or `about:` address, so for such a tab `open` brings it forward and fails with Firefox's reason.

`open --window-per-origin` keeps one window per origin, such as one per local server: a tab it does not find opens in the window that already shows a page of URL's origin (of several, the one whose tab was used last), else in a new window, rather than in the window focused last. The window the tab ends up in, found or new, gets a title that starts with the origin's host, `127.0.0.1:2718 — `, so a window manager can tell such windows apart, and `--json` gives that start as `titlePreface` (null without the option). A URL with no origin of its own (`file:`, `about:`, `data:`) goes to the window focused last, with no title prefix.

`goto URL` sends the tab it finds, matched as `open` matches, to URL's `#fragment` the same way, but leaves it in the background: it does not make the tab active or focus its window, and the jump takes the place of the tab's current history entry instead of adding one. It is for following work done elsewhere, such as scrolling a notebook to the cell under an editor's cursor. A URL without a fragment is refused (exit status 2), and when no tab shows URL nothing changes and the exit status is 1.

`close --older-than AGE` closes every tab you have not used for AGE (`30m`, `12h`, `7d`, `2w`): Firefox counts a tab as used until you leave it, and a tab you never looked at from when it opened. The tab on show in each window is in use, and pinned tabs are never closed; tabs in groups are not spared, so pin what you want kept. With `--dry-run` it lists each tab with how long it has gone unused.

`dedupe` closes every tab that shows the same page as another (the same address less its `#fragment`, `localhost` taken as `127.0.0.1`, private and normal windows apart). Of each set it keeps a pinned tab, else the active one, else one in a group, else the one used last, and it never closes a pinned tab. Closed tabs come back from History, Recently Closed Tabs.

### Rules

Tabs sort themselves into groups by the rules in `$XDG_CONFIG_HOME/tabctl/groups.toml`:

```toml
[[group]]
title = "marimo"
color = "blue"
urls = ["http://127.0.0.1:*/?file=*", "http://localhost:*/?file=*"]

[[group]]
title = "docs"
color = "green"
collapsed = true          # only when the group is made
urls = ["https://docs.*", "https://*.readthedocs.io/*"]
```

`urls` are shell-style patterns (`*`, `?`, `[...]`) matched against a tab's whole address, and a tab goes to the first rule it matches. Whenever a tab's address changes (it opens, you follow a link, a page rewrites its address), a tab that is in no group and not pinned goes into its window's group of the rule's title, made when there is none. A tab already in a group, or pinned, stays where it is, so a tab you take out of a group stays out until its address changes again. The file is read each time, so an edit counts from the next change.

`tabctl apply` does the same for every tab open, such as those open before you wrote a rule (`--rules FILE` reads another file), and also gives each existing group its rule's color, which the automatic sorting leaves alone.

### Tabs handed over to agents

Click tabctl's button in Firefox's toolbar to hand the tab on show over to agents, and click it again to take the tab back. The first time on a site, Firefox asks whether tabctl may access it; that is remembered, and about:addons takes it away again. A handed-over tab sits in a tab group of its own titled "🤖 agent", and goes back to its old group, or its pin, when you take it back. The hand-over also ends when the tab leaves that group or closes, and when Firefox or the extension restarts. A click within two seconds of `tabctl` bringing the tab forward does not count, since it was likely meant for the tab before. A keyboard shortcut for the button can be set in about:addons, gear menu, Manage Extension Shortcuts.

Nothing but that button hands a tab over: `tabctl` has no command for it. In a tab that is handed over, an agent can do this:

```sh
tabctl page ls                    # the tabs handed over
tabctl page read                  # the page as text, with a reference like [e12] on each control
tabctl page read --controls       # only what can be clicked or filled in
tabctl page click e12
tabctl page type e7 'some text'   # --append adds to what is there, --enter presses Enter after it
tabctl page select e9 'Green'
tabctl page scroll down           # up, top, bottom, or here e12
tabctl page press Escape          # Escape and the arrows, and Enter in a text field
tabctl page go https://example.org/
tabctl page wait                  # until the page differs from the one last read
tabctl page wait --text 'Saved'   # --gone TEXT, --url PATTERN, --answer
tabctl page cancel                # withdraw what waits for you
```

`--tab ID` names the tab when several are handed over. [`skills/firefox-tabs`](skills/firefox-tabs/SKILL.md) is a skill that teaches Claude Code this: link that folder into `~/.claude/skills/`.

**What waits for you.** The button shows a "?" and opens a small panel, and nothing happens until you press Allow there (the command ends with exit status 3) when an agent wants to:

- click something whose name says that it sends, publishes, buys, pays or deletes, in English, Portuguese, Spanish, French, German or Korean;
- submit a form that is not a search, or press Enter in a text field that is not a search field;
- do anything for the first time in a page with an embedded frame that may send the whole tab elsewhere (a sandboxed one with `allow-top-navigation`), since Firefox does not announce that. Google's reCAPTCHA, which is on many ordinary pages, is left out;
- go to a site you have not allowed in that tab, or send a form there, by an address, a link or whatever a click sets off in the page. Each host and port counts as a site of its own.

Firefox does not tell an extension of every way in which a tab moves, so these are not held back, also when an agent's action sets them off: a server that redirects, a page that sends the tab on as it loads (as single sign-on does), and an embedded frame that sends the tab to another address of the same site, such as `pay.example.org` beside `app.example.org`, or anywhere if you allow pop-ups there. If the tab ends up on a site you have not allowed, the agent can neither read nor act there until you allow it. The button shows a "?" as soon as it does, and names the site when you point at it or click it.

Forms and sites are not judged by how a page is written: Firefox itself announces every form that is sent from the pages tabctl can see into, wherever it goes, and, but for the ways above, every address that the tab is about to load, and tabctl stops what you have not allowed. It keeps doing so after the agent's last action, until you click or press a key in the page, answer a dialog of its or take the tab back. What is stopped then, and cannot be told for certain to come from the action (a form that a script sends a moment later), is not put to you as a question: the agent is told, the button shows a "!" and says what it was, and you can do it yourself. While you are clicking or typing in the page yourself, and for five seconds after, the agent waits.

The names are only a net. A page's script can send what it likes without a form, so an icon with no name, or a "Continue" that places an order by script, goes through, and so does a link such as "Buy tickets", which most often leads to a page that says more. Hand over only what you would let the agent act on. A site's own scripts can also send what is typed there wherever they like, as they always could, with or without an agent, so hand over tabs of sites you trust with it.

An Allow does what the panel shows and nothing else: the control, the text around it, and the whole address. If any of that has changed by the time you press it, nothing is done and you are asked again. For a button named to send, buy or delete, that includes a form that its script then sends to the same site. What the fields of a form hold is not shown. An Allow can also lead to a second question, such as the form that a button's script then sends.

**What an agent does not get:** what is in a password, card or one-time-code field, which it cannot fill in either. A field counts as one by its type, its `autocomplete` or its name, id, label or placeholder, so one that a site labels as nothing of the kind is read like any other, and so may be a password that the page was already showing as plain text when you handed the tab over. It cannot upload files.

**Firefox's Back button** passes over pages that only the agent has been on, since you never clicked in them. It may be greyed out if you never clicked in the tab at all. That is Firefox's rule for any page that a script opens.

**What a page can do to an agent.** A page's text can try to give the agent instructions. `read` puts it between two lines with a random mark that the page cannot know, and removes characters that cannot be seen, but whether the agent keeps to your instructions is up to the agent.

**What does not work.** Clicks and typing are ordinary scripted events, which a site can tell from yours and may ignore; `tabctl` says when nothing on the page changed. Frames from other sites are not read, and a link that opens a new tab is refused, since the new tab would not be handed over. While a tab is handed over, any program running as you can use it through tabctl, as with the other commands.

## How it works

When the extension starts it connects to the native host `dev.jaeho.tabctl` (`tabctl native-host`, `src/tabctl/host.py`), which Firefox starts and keeps while the connection is open, and reconnects with a growing delay if it closes. The host listens on `$XDG_RUNTIME_DIR/tabctl/host.sock`, readable by this user only. Each `tabctl` call sends one JSON request line there; the host passes it to the extension (`extension/background.js`) with an id and returns the extension's reply. Replies wait up to 4 s, and the command up to 6 s.

The hand-overs, and what may be done in them, are held in the extension alone (`extension/handover.js`), in memory: the command line and the host only pass requests on. `extension/page.js` is put into a handed-over page at each `tabctl page` call, and reads it and acts on it there. The extension declares every site as an optional permission and asks Firefox for one at a time.

The extension also tells the host each time a tab's address changes. The host reads the rules, asks the extension for the tabs and groups, and asks it to group the tabs that moved, one batch at a time, so tabs that open together for a group that is not there yet make one group. If the rules file is broken, the host writes why to Firefox's standard error and leaves the tabs be; `tabctl apply` shows the same error.

### More than one Firefox

Each Firefox running the extension starts a host of its own, and Firefox passes its environment to the host. A host whose Firefox was started with `TABCTL_INSTANCE=NAME` in its environment listens on `NAME.sock` beside `host.sock`, and `tabctl --instance NAME` (or `TABCTL_INSTANCE=NAME tabctl`) talks to that Firefox. A Firefox started without it is the default instance, on `host.sock`.

Two instances with the same name share one socket, and only the first to connect gets it: the other's host finds the socket taken and exits, and its extension tries again with a growing delay until Firefox suspends its idle background. A name is letters, digits, `-` and `_`.

## Releasing

Mozilla signs each version for self-distribution (AMO's unlisted channel), and the release on GitHub carries the signed XPI. The AMO API credentials, made at <https://addons.mozilla.org/developers/addon/api/key/>, live in the Secret Service; store them once from a terminal (each command prompts for the value):

```sh
secret-tool store --label='tabctl AMO JWT issuer' service tabctl-amo key jwt-issuer
secret-tool store --label='tabctl AMO JWT secret' service tabctl-amo key jwt-secret
```

Then, from a clean `main` that matches GitHub:

```sh
make release VERSION=0.3.1
```

It runs the tests and lint, writes the version into `extension/manifest.json`, `pyproject.toml` and the package, has AMO sign the extension (it waits up to 15 minutes; Mozilla says signing can take up to 24 hours), adds the signed XPI to `updates.json` with its SHA-256, commits and tags `v0.3.1`, publishes the GitHub release, and pushes `main` last, so `updates.json` never names an XPI that is not up yet. If signing fails the version files go back as they were. If AMO took the upload but signing outlasted the wait, download the signed XPI from AMO's developer hub once it is ready and run `scripts/release 0.3.1 --signed-xpi PATH`.

`make xpi` builds the extension unsigned, as `dist/tabctl.xpi`, for trying a change in a Firefox that takes unsigned add-ons (Developer Edition, Nightly or ESR, with `xpinstall.signatures.required` set to false).

## Development

```sh
make test            # rules, the host's protocol and the launcher, on scratch sockets
make check-firefox   # end to end in a headless Firefox (~40 s)
make check-page      # `tabctl page` the same way (~30 s)
make try             # this tree's extension in a Firefox window with a profile of its own
make lint
```

`make check-firefox` runs Firefox headless with its own HOME, profile and runtime directory, loads the extension unpacked from `extension/`, and drives every command through the launcher, including that the host stays connected after Firefox's idle timeout for backgrounds has passed. It never touches your Firefox, its profile or the host you installed. `make check-page` does the same for `tabctl page`, and clicks the toolbar button and answers Firefox's prompt through Marionette, which only that scratch Firefox is started with.

Not checked yet: whether `open` raises the Firefox window on Wayland. It activates the tab and asks Firefox to focus its window; whether that window comes to the front is up to the compositor.

## License

MIT
