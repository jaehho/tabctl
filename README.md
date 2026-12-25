# tabctl

List, focus, open, close and group Firefox tabs from the command line, sort tabs into tab groups by rules, and close duplicate tabs or tabs you have not used for a while.

While you have it switched on, it also lets an AI agent, such as Claude Code, read, click, type and log in in your open tabs without you there: see [Agents in your tabs](#agents-in-your-tabs).

A Firefox extension keeps a connection open to a small native host, and the `tabctl` command reaches the host over a Unix socket. The extension carries out each request with Firefox's `tabs` and `tabGroups` APIs, so it works on the Firefox you have open, with its real tab groups.

## Install

Needs Firefox 140 or later and Python 3.11 or later, with nothing beyond the standard library. For agents to log in, it also needs [`rbw`](https://github.com/doy/rbw), a command-line client for Bitwarden, set up with your account, and before Firefox 153 it refuses a login form that goes to another host of the same site.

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

### Agents in your tabs

Click tabctl's button in Firefox's toolbar and press "Switch on". From then until you switch it off, or Firefox quits, any agent on this computer can work in all your open tabs, signed in as you, and nothing it does waits for you. Nothing but that button switches it on: `tabctl` has no command for it. The first time, Firefox asks whether tabctl may access all sites.

**tabctl is not a security boundary.** While it is switched on, an agent can do in your Firefox whatever you can: read your mail, send, buy, post and delete. Text on a page may talk it into something you did not ask for. tabctl marks page text as the page's, fills in your logins without showing an agent the password, and keeps a [record](#the-record) that you can read. The rest is up to you and the agent.

An agent can do this:

```sh
tabctl page ls                             # all open tabs, with their numbers
tabctl page go https://example.org/        # in a new tab in the background, or in --tab 12
tabctl page read --tab 12                  # the page as text, with a reference like [e7] on each control
tabctl page click e7 --tab 12
tabctl page type e9 'some text' --tab 12   # --append adds to what is there, --enter presses Enter after it
tabctl page select e4 'Green' --tab 12
tabctl page upload e5 cv.pdf --tab 12      # gives files to the page's file chooser
tabctl page press Escape --tab 12          # Escape, Enter and the arrows
tabctl page scroll down --tab 12           # up, top, bottom, or here e7
tabctl page login --tab 12                 # with what Bitwarden has saved for that page
tabctl page wait --tab 12                  # until the page differs from the one last read
tabctl page log                            # the record of all this
```

[`skills/firefox-tabs`](skills/firefox-tabs/SKILL.md) is a skill that teaches Claude Code this: link that folder into `~/.claude/skills/`.

#### Logins

When you switch agents on, `rbw` unlocks your vault, which may ask you for the master password. tabctl reads the logins into the memory of its native host and locks `rbw` again if it was locked before. It forgets them when you switch agents off or Firefox quits. That memory is kept out of swap, but hibernating writes all memory to disk, the logins with it: switch agents off before you hibernate, or encrypt your swap. The passwords that were filled in, those alone, stay in Firefox's own memory until it quits, so that a page that still shows one does not give it away when you switch agents on again. For them, quit Firefox before you hibernate, or encrypt your swap.

A login is filled in only on an `https` page whose host and port are exactly those of an address saved with it, only in the page itself and not in a frame, and only when it is sent to the same site. Some login pages also ask which server to log in to, and a link can fill that in: while such a field holds what looks like an outside address, nothing is filled in. If a site signs you in on another host, add that address to the login in Bitwarden. A one-time code is filled in too if its key is saved there. The agent gets to see neither the password nor the code, also when the page shows them afterwards. What is in password and code fields is never told, and an agent cannot type in them.

In a few cases, all of them rare, a login can still go astray. To another site:

- when a login page takes the server to log in to from its address, an earlier step or a hidden field, and shows no field that names it: a link can then choose the server;
- when the site's own script sends the login elsewhere, or changes where the form goes just as the button is pressed.

To the agent:

- up to three characters of a password, where `tabctl` cuts a long text in the middle of it;
- a password that a page shows in an unusual encoding, reversed for one;
- a short password that an agent guesses: that it is hidden confirms the guess.

#### The record

Each `tabctl page` command is written down before it is done, and again with how it ended: the time, the session and process it came from, the tab, the address, the control and the result. Uploaded files are named with their folders. What was typed is cut to 40 characters, and no page text, password, code or card number that was typed in a card field is in it. `tabctl page log` prints the last day, `--since` and `--until` another time, and `--json` the entries as they are in the file, `/var/log/tabctl/NAME.jsonl`. The button's panel shows the same in short: forms sent, buttons pressed, files uploaded and logins each on a line, and what came between them on one.

The file has to be made once, by root. Until then agents work all the same, and the panel says that nothing is written to disk:

```sh
sudo sh -c 'cd /var/log && install -d tabctl && install -m 600 -o "$SUDO_USER" /dev/null "tabctl/$SUDO_USER.jsonl" && chattr +a "tabctl/$SUDO_USER.jsonl"'
```

That mark, append-only, lets you and your programs add to the file and nothing else, so an agent that is talked into hiding what it did cannot change or remove an entry. Nothing deletes old entries either. To clear it:

```sh
sudo sh -c 'cd /var/log/tabctl && chattr -a "$SUDO_USER.jsonl" && : > "$SUDO_USER.jsonl" && chattr +a "$SUDO_USER.jsonl"'
```

What it does not do:

- It stops nothing.
- Any program of yours can add entries that are not true. None can take a true one away.
- It knows only what goes through `tabctl page`. A program with your rights can read Firefox's files, its cookies for one, or replace tabctl's own programs so that later commands go unrecorded. When the native host is stopped or replaced while agents are on, they are switched off, and the panel says so.

#### What does not work

Clicks and typing are ordinary scripted events, which a site can tell from yours and may ignore; `tabctl` says when nothing on the page changed. Files go only into a file chooser that is on the page, at most 100 MB at a time: a page that only takes files dropped on it, or makes its chooser at the click, is for you. A tab that Firefox has not loaded since it started is loaded when an agent first works in it. Frames from other sites are not read. A question that a page asks in a dialog of Firefox's own (`confirm`) is yours to answer, and holds up what agents can do in that tab. A page that you have worked in and that asks before it is left stays as it is, and so does one whose server wants a login in such a dialog, since those would switch you to that tab. More is in [#9](https://github.com/jaehho/tabctl/issues/9).

## How it works

When the extension starts it connects to the native host `dev.jaeho.tabctl` (`tabctl native-host`, `src/tabctl/host.py`), which Firefox starts and keeps while the connection is open, and reconnects with a growing delay if it closes. The host listens on `$XDG_RUNTIME_DIR/tabctl/host.sock`, readable by this user only. Each `tabctl` call sends one JSON request line there; the host passes it to the extension (`extension/background.js`) with an id and returns the extension's reply. Replies wait up to 4 s, and the command up to 6 s; for `tabctl page`, which may wait for a slow page, 14 s and 16 s.

Whether agents are switched on, and what they may do where, is held in the extension alone (`extension/agents.js`), in memory. `extension/page.js` is put into a page at each `tabctl page` call, and reads it and acts on it there. The host holds the logins (`src/tabctl/vault.py`), in memory that is kept out of swap and closed to your other programs, and writes the record (`src/tabctl/pagelog.py`). Other programs of yours can open the pipes between Firefox and the host, so whatever concerns agents is signed there with a key that is new for each host, and passwords are hidden (`src/tabctl/channel.py`).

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
make check-page      # `tabctl page` the same way (~3 min)
make try             # this tree's extension in a Firefox window with a profile of its own
make lint
```

`make check-firefox` runs Firefox headless with its own HOME, profile and runtime directory, loads the extension unpacked from `extension/`, and drives every command through the launcher, including that the host stays connected after Firefox's idle timeout for backgrounds has passed. It never touches your Firefox, its profile or the host you installed. `make check-page` does the same for `tabctl page`, and clicks the toolbar button and answers Firefox's prompt through Marionette, which only that scratch Firefox is started with. Its sites are made up and served on this computer, its `rbw` is a stub, and since only root can make a file append-only, its host is told that the scratch record is. `scripts/check-page login panel` runs only the parts named.

Not checked yet: whether `open` raises the Firefox window on Wayland. It activates the tab and asks Firefox to focus its window; whether that window comes to the front is up to the compositor.

## License

MIT
