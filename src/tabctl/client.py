"""The CLI's side of the host's socket."""

import json
import os
import re
import socket
import tempfile
from collections.abc import Mapping
from pathlib import Path

REQUEST_TIMEOUT_S = 6.0
# Above the host's PAGE_TIMEOUT_S.
PAGE_REQUEST_TIMEOUT_S = 16.0
# What must not be done a second time by mistake.
ACTING = ("page-act", "page-login", "page-go")
SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID"
INSTANCE_NAME = re.compile(r"[A-Za-z0-9_-]+")


class TabctlError(Exception):
    """A request that the host or Firefox could not carry out."""


def find_socket(
    environ: Mapping[str, str], instance: str | None = None
) -> Path:
    """Where the host of a Firefox instance listens, under
    XDG_RUNTIME_DIR when it is set.

    The instance is the one named, else TABCTL_INSTANCE's, which a host
    inherits from the Firefox that started it. Without a name it is
    the default instance, at host.sock. Raises ValueError for a name
    that is not letters, digits, - and _.
    """
    runtime = environ.get("XDG_RUNTIME_DIR") or (
        Path(tempfile.gettempdir()) / f"tabctl-{os.getuid()}"
    )
    name = instance or environ.get("TABCTL_INSTANCE")
    if not name:
        return Path(runtime) / "tabctl" / "host.sock"
    if not INSTANCE_NAME.fullmatch(name):
        raise ValueError(
            f"instance name {name!r}: use letters, digits, - and _"
        )
    return Path(runtime) / "tabctl" / f"{name}.sock"


def tell_caller(environ: Mapping[str, str]) -> dict:
    """For the record of what agents did (pagelog.py): the session this
    command runs in, where its harness names one, and the folder."""
    try:
        folder = str(Path.cwd())
    except FileNotFoundError:
        folder = ""
    return {"session": environ.get(SESSION_VARIABLE, ""), "folder": folder}


def warn_of_effect(command: str) -> str:
    """What to add when the answer to command is missing."""
    if command not in ACTING:
        return ""
    return (
        ". The action may have been done: read the page before trying again"
    )


def send_request(
    path: Path,
    command: str,
    args: dict,
    *,
    timeout: float = REQUEST_TIMEOUT_S,
):
    """Send one request through the host and return Firefox's result."""
    request = {"cmd": command, "args": args}
    if command.startswith("page-"):
        request["caller"] = tell_caller(os.environ)
        timeout = max(timeout, PAGE_REQUEST_TIMEOUT_S)
    line = json.dumps(request).encode() + b"\n"
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(str(path))
            sock.sendall(line)
            reply_line = sock.makefile("rb").readline()
    except (FileNotFoundError, ConnectionRefusedError):
        raise TabctlError(
            f"Firefox is not connected (no host at {path}): is it "
            "running, with the tabctl extension installed?"
        ) from None
    except (BrokenPipeError, ConnectionResetError):
        error = "the host closed the connection"
        raise TabctlError(error + warn_of_effect(command)) from None
    except TimeoutError:
        error = f"no answer within {timeout:g} s"
        raise TabctlError(error + warn_of_effect(command)) from None
    if not reply_line:
        error = "the host closed the connection without answering"
        raise TabctlError(error + warn_of_effect(command))
    reply = json.loads(reply_line)
    if not reply.get("ok"):
        raise TabctlError(reply.get("error", "Firefox gave no reason"))
    return reply.get("result")
