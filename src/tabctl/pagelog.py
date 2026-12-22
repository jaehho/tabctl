"""The record of what agents did with `tabctl page`, on disk.

The native host writes one JSON object per command and line, in a file
per day that only the user can read, and deletes files after KEEP_DAYS.
What is in an entry the extension decides (recorded, in
extension/agents.js), which knows what is secret: no page text, at most
the start of what was typed, and nothing from a password, card or code
field or a login. It is for reading afterwards: it stops nothing, and
any program that runs as the user can change it.
"""

import json
import os
import re
from collections.abc import Iterator, Mapping
from datetime import date, datetime, timedelta
from pathlib import Path

from tabctl.stale import UNIT_SECONDS, parse_age

KEEP_DAYS = 30
FILE_NAME = re.compile(r"(\d{4}-\d\d-\d\d)\.jsonl")
# What a program says of itself is cut, since it could say anything.
CALLER_LIMIT = 200


def find_log_dir(environ: Mapping[str, str]) -> Path:
    state = environ.get("XDG_STATE_HOME")
    home = Path(state) if state else Path.home() / ".local" / "state"
    return home / "tabctl" / "page-log"


def list_files(folder: Path) -> list[tuple[date, Path]]:
    """The log's files and their days, oldest first."""
    if not folder.is_dir():
        return []
    named = ((FILE_NAME.fullmatch(p.name), p) for p in folder.iterdir())
    return sorted((date.fromisoformat(m[1]), p) for m, p in named if m)


def write_entry(folder: Path, entry: dict, now: datetime) -> None:
    """Add an entry to the file of the day; a new day's first one also
    deletes the files that are too old."""
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / f"{now.date().isoformat()}.jsonl"
    if not path.exists():
        for day, old in list_files(folder):
            if day < now.date() - timedelta(days=KEEP_DAYS):
                old.unlink(missing_ok=True)
    line = {"time": now.isoformat(timespec="seconds"), **entry}
    file = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        os.write(file, json.dumps(line, ensure_ascii=False).encode() + b"\n")
    finally:
        os.close(file)


def describe_caller(told: object, pid: int) -> dict:
    """Who asked: its process, and what the tabctl command tells of the
    session that it runs in, which nothing vouches for."""
    known = told if isinstance(told, dict) else {}
    texts = {
        key: value[:CALLER_LIMIT]
        for key in ("session", "folder")
        if isinstance(value := known.get(key), str) and value
    }
    return {**texts, "pid": pid}


def parse_time(text: str, now: datetime) -> datetime:
    """A time written as an age (90m, 2d), a time of today (14:30) or a
    date with or without a time (2026-12-22T14:30)."""
    if text[-1:] in UNIT_SECONDS:
        return now - timedelta(seconds=parse_age(text))
    try:
        if re.fullmatch(r"\d\d?:\d\d", text):
            hour, minute = map(int, text.split(":"))
            return now.replace(
                hour=hour, minute=minute, second=0, microsecond=0
            )
        return datetime.fromisoformat(text).astimezone()
    except ValueError:
        raise ValueError(
            f"not a time: {text!r} (write 90m, 2d, 14:30 or 2026-12-22T14:30)"
        ) from None


def read_entries(
    folder: Path, since: datetime, until: datetime
) -> Iterator[dict]:
    """The entries from `since` to `until`, oldest first. A line that is
    broken, such as one that a full disk cut off, is left out."""
    for day, path in list_files(folder):
        if not since.date() <= day <= until.date():
            continue
        for line in path.read_text(errors="replace").splitlines():
            try:
                entry = json.loads(line)
                at = datetime.fromisoformat(entry["time"])
            except (ValueError, KeyError, TypeError):
                continue
            # The entries' times have no fractions of a second.
            if since.replace(microsecond=0) <= at <= until:
                yield entry
