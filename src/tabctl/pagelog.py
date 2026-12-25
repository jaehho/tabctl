"""The record of what agents did with `tabctl page`, on disk.

The native host adds a line of JSON before each command is carried out
and one with its result (PageLog, in host.py, and recorded, in
extension/agents.js). The file belongs to the user but is append-only,
which only root can set or undo (chattr(1)): a program that runs as the
user can add lines, forged ones too, but not change or remove any. So
nothing here deletes old entries; README.md says how the user does.
"""

import fcntl
import json
import os
import pwd
import re
import struct
from collections.abc import Iterator
from datetime import datetime, timedelta
from pathlib import Path

from tabctl.stale import UNIT_SECONDS, parse_age

# Not taken from the environment, which a program of the user can set.
LOG_DIR = Path("/var/log/tabctl")
# From linux/fs.h.
FS_IOC_GETFLAGS = 0x80086601
FS_APPEND_FL = 0x20
# What a program says of itself is cut, since it could say anything.
CALLER_LIMIT = 200


class LogError(Exception):
    """An entry cannot be written."""


class LateError(LogError):
    """What is to be written down has already been given up."""


def find_log() -> Path:
    return LOG_DIR / f"{pwd.getpwuid(os.getuid()).pw_name}.jsonl"


def is_append_only(file: int) -> bool:
    flags = fcntl.ioctl(file, FS_IOC_GETFLAGS, bytes(struct.calcsize("l")))
    return bool(struct.unpack("l", flags)[0] & FS_APPEND_FL)


def write_entry(path: Path, entry: dict, now: datetime) -> None:
    """Add an entry; LogError if it is not in the file afterwards."""
    time = now.isoformat(timespec="milliseconds")
    line = json.dumps({**entry, "time": time})
    # A line of its own even after one that a program left unfinished.
    data = f"\n{line}\n".encode()
    try:
        file = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
        try:
            if not is_append_only(file):
                raise LogError(f"{path} is not append-only (see README.md)")
            if os.write(file, data) != len(data):
                raise LogError(f"{path} took only a part of an entry")
        finally:
            os.close(file)
    except FileNotFoundError:
        raise LogError(f"{path} is not set up yet (see README.md)") from None
    except OSError as error:
        raise LogError(str(error)) from None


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
    path: Path, since: datetime, until: datetime
) -> Iterator[dict | None]:
    """The entries from `since` to `until` in the file's order, and None
    for each line that is not an entry."""
    with path.open(encoding="utf-8", errors="replace", newline="\n") as file:
        for line in file:
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
                at = datetime.fromisoformat(entry["time"])
                is_wanted = since <= at <= until
            except (ValueError, KeyError, TypeError):
                yield None
                continue
            if is_wanted:
                yield entry
