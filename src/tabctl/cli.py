"""tabctl's command line."""

import argparse
import asyncio
import json
import os
import sys
import time
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

from tabctl import __version__
from tabctl.client import TabctlError, find_socket, send_request
from tabctl.dedupe import plan_closures
from tabctl.host import HostRunningError, run_host
from tabctl.model import (
    COLORS,
    format_group,
    format_listing,
    parse_group,
    parse_listing,
)
from tabctl.page import add_page_parser, clean_text, run_page
from tabctl.rules import (
    default_rules_path,
    describe_step,
    plan_steps,
    read_rules,
    step_request,
)
from tabctl.stale import find_stale_tabs, format_age, parse_age

# Firefox drops these from both ends of an address, as the WHATWG URL
# standard says; urlsplit drops them only from the start, so "URL# "
# would have a fragment here and none in Firefox.
C0_CONTROL_OR_SPACE = "".join(map(chr, range(0x21)))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="tabctl",
        description="List, focus, open and group Firefox tabs.",
    )
    parser.add_argument(
        "--version", action="version", version=f"tabctl {__version__}"
    )
    parser.add_argument(
        "--instance",
        metavar="NAME",
        help="the Firefox started with TABCTL_INSTANCE=NAME "
        "(default: $TABCTL_INSTANCE, else the one started without)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    ls = sub.add_parser("ls", help="list windows, groups and tabs")
    add_json(ls)

    open_ = sub.add_parser(
        "open",
        help="bring the tab showing URL forward, or open it in a new tab",
    )
    open_.add_argument("url")
    add_match_param(open_)
    open_.add_argument(
        "--new", action="store_true", help="always open a new tab"
    )
    open_.add_argument(
        "--window-per-origin",
        action="store_true",
        help="open a new tab in the window showing URL's origin, else in "
        "a new window, and start that window's title with the origin's host",
    )
    add_json(open_)

    goto = sub.add_parser(
        "goto",
        help="send the tab showing URL to URL's #fragment, "
        "without bringing it forward",
    )
    goto.add_argument("url", type=url_with_fragment)
    add_match_param(goto)
    add_json(goto)

    group = sub.add_parser(
        "group", help="put tabs in a new group, or in GROUP_ID with --into"
    )
    group.add_argument("tab_ids", type=int, nargs="+", metavar="TAB_ID")
    group.add_argument("--into", type=int, metavar="GROUP_ID")
    add_looks(group)
    add_json(group)

    ungroup = sub.add_parser("ungroup", help="take tabs out of their groups")
    ungroup.add_argument("tab_ids", type=int, nargs="+", metavar="TAB_ID")

    close = sub.add_parser(
        "close", help="close tabs by id, or every tab unused for a while"
    )
    close.add_argument("tab_ids", type=int, nargs="*", metavar="TAB_ID")
    close.add_argument(
        "--older-than",
        metavar="AGE",
        help="instead of ids: every unpinned tab not used for AGE "
        "(30m, 12h, 7d, 2w)",
    )
    add_dry_run(close)
    add_json(close)

    dedupe = sub.add_parser(
        "dedupe",
        help="close tabs showing the same page as another, keeping one",
    )
    add_dry_run(dedupe)
    add_json(dedupe)

    edit = sub.add_parser(
        "edit-group", help="change a group's title, color or collapse"
    )
    edit.add_argument("group_id", type=int)
    add_looks(edit)
    add_json(edit)

    apply = sub.add_parser(
        "apply", help="sort ungrouped tabs into groups by the rules file"
    )
    apply.add_argument(
        "--rules",
        type=Path,
        metavar="FILE",
        help="rules file (default $XDG_CONFIG_HOME/tabctl/groups.toml)",
    )
    add_dry_run(apply)
    add_json(apply)

    add_page_parser(sub)

    # Firefox runs the host with the manifest's path and the
    # extension's id as arguments; neither is needed.
    host = sub.add_parser("native-host", help=argparse.SUPPRESS)
    host.add_argument("firefox_args", nargs="*")
    return parser


def url_with_fragment(url: str) -> str:
    """url, refused when it has no #fragment: goto moves only within a
    page, since any other change of address reloads it."""
    if not urlsplit(url.rstrip(C0_CONTROL_OR_SPACE)).fragment:
        raise argparse.ArgumentTypeError(f"{url} has no #fragment")
    return url


def add_match_param(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--match-param",
        action="append",
        default=[],
        metavar="NAME",
        help="match a tab on origin, path and this query parameter "
        "(repeatable) instead of the whole address",
    )


def add_json(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--json", action="store_true", help="print the result as JSON"
    )


def add_dry_run(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "-n",
        "--dry-run",
        action="store_true",
        help="only say what it would do",
    )


def add_looks(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--title")
    parser.add_argument("--color", choices=COLORS)
    folded = parser.add_mutually_exclusive_group()
    folded.add_argument(
        "--collapsed", dest="collapsed", action="store_true", default=None
    )
    folded.add_argument("--expanded", dest="collapsed", action="store_false")


def looks_args(args: argparse.Namespace) -> dict:
    return {
        "title": args.title,
        "color": args.color,
        "collapsed": args.collapsed,
    }


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "native-host":
        try:
            asyncio.run(
                run_host(
                    find_socket(os.environ),
                    rules_path=default_rules_path(os.environ),
                )
            )
        except (HostRunningError, ValueError) as error:
            print(f"tabctl native-host: {error}", file=sys.stderr)
            return 1
        return 0
    try:
        socket_path = find_socket(os.environ, args.instance)
        if args.command == "page":
            status = run_page(args, partial(send_request, socket_path))
        else:
            status = run_command(args, socket_path)
        sys.stdout.flush()
    except BrokenPipeError:
        # What reads the output, such as `head`, has had enough. Python
        # writes the rest when it exits, which would fail again.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 1
    except TabctlError as error:
        print(f"tabctl: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError) as error:
        print(f"tabctl: {error}", file=sys.stderr)
        return 1
    return status


def run_command(args: argparse.Namespace, socket_path: Path) -> int:
    def ask(command: str, request: dict):
        return send_request(socket_path, command, request)

    if args.command == "ls":
        raw = ask("list", {})
        emit(args, raw, format_listing(parse_listing(raw)))
    elif args.command == "open":
        result = ask(
            "open",
            {
                "url": args.url,
                "matchParams": args.match_param,
                "newTab": args.new,
                "perOrigin": args.window_per_origin,
            },
        )
        if args.window_per_origin and "titlePreface" not in result:
            print(
                "tabctl: the extension is older than --window-per-origin, "
                "so the tab went to the window focused last",
                file=sys.stderr,
            )
        verb = "opened" if result["created"] else "focused"
        emit(args, result, f"{verb} tab {result['tab']['id']}")
    elif args.command == "goto":
        result = ask(
            "goto", {"url": args.url, "matchParams": args.match_param}
        )
        tab = result["tab"]
        if tab is None:
            raise TabctlError(f"no tab shows {args.url}")
        fragment = urlsplit(tab["url"]).fragment
        emit(args, result, f"tab {tab['id']} at #{fragment}")
    elif args.command == "group":
        request = {"tabIds": args.tab_ids, **looks_args(args)}
        if args.into is not None:
            request["groupId"] = args.into
        group = ask("group", request)
        emit(args, group, format_group(parse_group(group)))
    elif args.command == "ungroup":
        ask("ungroup", {"tabIds": args.tab_ids})
    elif args.command == "close":
        return close_tabs(args, ask)
    elif args.command == "dedupe":
        return close_duplicates(args, ask)
    elif args.command == "edit-group":
        group = ask(
            "edit-group", {"groupId": args.group_id, **looks_args(args)}
        )
        emit(args, group, format_group(parse_group(group)))
    elif args.command == "apply":
        return apply_rules(args, ask)
    return 0


def apply_rules(args: argparse.Namespace, ask) -> int:
    rules = read_rules(args.rules or default_rules_path(os.environ))
    listing = parse_listing(ask("list", {}))
    steps = plan_steps(listing, rules)
    lines = [describe_step(step, listing) for step in steps]
    if not args.dry_run:
        for step in steps:
            ask(*step_request(step))
    record = {
        "applied": not args.dry_run,
        "steps": [
            {"command": c, "args": a} for c, a in map(step_request, steps)
        ],
    }
    text = "\n".join(lines) if lines else "nothing to do"
    emit(args, record, text)
    return 0


def close_tabs(args: argparse.Namespace, ask) -> int:
    if args.older_than is not None:
        if args.tab_ids:
            raise ValueError("close takes tab ids or --older-than, not both")
        return close_stale(args, ask)
    if not args.tab_ids:
        raise ValueError("close takes tab ids or --older-than AGE")
    if args.dry_run or args.json:
        raise ValueError("--dry-run and --json go with --older-than")
    _, problem = close_and_look(ask, args.tab_ids)
    if problem:
        raise TabctlError(problem)
    return 0


def close_and_look(ask, tab_ids: list[int]) -> tuple[set[int], str]:
    """Close tabs; those that are gone, and what went wrong if it did.

    Where a page has something unsaved, Firefox asks the user, and does
    not answer before they do.
    """
    if not tab_ids:
        return set(), ""
    said = []
    is_slow = False
    try:
        ask("close", {"tabIds": tab_ids})
    except TabctlError as error:
        said.append(str(error))
        is_slow = "did not answer" in said[0]
    try:
        shown = {t.id for t in parse_listing(ask("list", {})).tabs}
    except TabctlError:
        if said:
            raise
        # Firefox quits with its last tab.
        return set(tab_ids), ""
    kept = sorted(shown & set(tab_ids))
    if is_slow and not kept:
        return set(tab_ids), ""
    if kept:
        said.append(
            f"still open: {', '.join(map(str, kept))} (where something may be "
            "unsaved, Firefox asks the user first)"
        )
    return set(tab_ids) - shown, "; ".join(said)


def close_stale(args: argparse.Namespace, ask) -> int:
    age_s = parse_age(args.older_than)
    listing = parse_listing(ask("list", {}))
    now_ms = time.time_ns() // 1_000_000
    stale = find_stale_tabs(listing, cutoff_ms=now_ms - age_s * 1000)
    problem = ""
    if not args.dry_run:
        gone, problem = close_and_look(ask, [t.id for t in stale])
        stale = [t for t in stale if t.id in gone]
    lines = [
        f"close {t.id:>4} "
        f"(unused {format_age((now_ms - t.last_accessed) / 1000)}) "
        f"{t.title}  {t.url}"
        for t in stale
    ]
    record = {
        "applied": not args.dry_run,
        "closures": [
            {"tabId": t.id, "lastAccessed": t.last_accessed} for t in stale
        ],
    }
    if not stale and not problem:
        lines = [f"no tab unused for {args.older_than}"]
    emit(args, record, "\n".join(lines))
    if problem:
        raise TabctlError(problem)
    return 0


def close_duplicates(args: argparse.Namespace, ask) -> int:
    listing = parse_listing(ask("list", {}))
    closures = plan_closures(listing)
    problem = ""
    if not args.dry_run:
        gone, problem = close_and_look(ask, [c.tab_id for c in closures])
        closures = [c for c in closures if c.tab_id in gone]
    tabs = {t.id: t for t in listing.tabs}
    lines = [
        f"close {c.tab_id:>4} (keeping {c.kept_id}) "
        f"{tabs[c.tab_id].title}  {tabs[c.tab_id].url}"
        for c in closures
    ]
    record = {
        "applied": not args.dry_run,
        "closures": [
            {"tabId": c.tab_id, "keptId": c.kept_id} for c in closures
        ],
    }
    if not closures and not problem:
        lines = ["no duplicates"]
    emit(args, record, "\n".join(lines))
    if problem:
        raise TabctlError(problem)
    return 0


def emit(args: argparse.Namespace, record, text: str) -> None:
    """Print record, or text, in which pages have named their tabs."""
    lines = "\n".join(clean_text(line) for line in text.split("\n"))
    print(json.dumps(record) if args.json else lines)
