"""The native messaging host: it relays the CLI's requests to Firefox.

Firefox starts it when the extension connects and stops it when the
port closes. Firefox and the host trade JSON objects, each behind its
length as a 4-byte unsigned integer in native byte order. The CLI
reaches the host through a Unix socket, one JSON object per line each
way: {"cmd", "args"} in, {"ok", "result" | "error"} out.

The extension also says when a tab's address changes, as {"event":
"url", "tabId"}, and the host puts that tab in its rule's group, by
the rules file as it is then. And it says when the user switches agents
on or off, what login a page takes, which vault.py answers, and what it
is about to do for `tabctl page`, which pagelog.py writes down first.
None of this passes through the socket, and all of it is signed
(channel.py).
"""

import asyncio
import itertools
import json
import os
import signal
import socket
import struct
import sys
from collections.abc import Callable
from datetime import datetime
from functools import partial
from pathlib import Path

from tabctl import __version__
from tabctl.channel import Channel
from tabctl.client import warn_of_effect
from tabctl.model import parse_listing
from tabctl.pagelog import (
    LateError,
    LogError,
    describe_caller,
    find_log,
    write_entry,
)
from tabctl.rules import plan_tab_steps, read_rules, step_request
from tabctl.vault import Vault, close_memory

LENGTH = struct.Struct("=I")
PEER = struct.Struct("=iII")  # process, user and group (unix(7))
REPLY_TIMEOUT_S = 4.0
# More than the extension takes at most: to look, to have the entry
# written, and to act or read (agents.js).
PAGE_TIMEOUT_S = 14.0
# What Firefox takes in one message from a host.
REQUEST_LIMIT = 1024 * 1024
# Firefox hangs up on a longer one; this leaves room for the seal.
FRAME_LIMIT = 1024 * 1024 - 1024
PAGE_PREFIX = "page-"


class HostRunningError(Exception):
    """Another live host already listens on the socket."""


class ExtensionError(Exception):
    """The extension answered a request with an error."""


def encode_native(message: dict) -> bytes:
    """Frame message for Firefox: its length, then its JSON."""
    body = json.dumps(message).encode()
    return LENGTH.pack(len(body)) + body


async def read_native(reader: asyncio.StreamReader) -> dict:
    """The next message from Firefox.

    Raises asyncio.IncompleteReadError once Firefox closes the pipe.
    """
    (size,) = LENGTH.unpack(await reader.readexactly(LENGTH.size))
    return json.loads(await reader.readexactly(size))


class Relay:
    """Requests sent to the extension, each awaiting its reply by id."""

    def __init__(self, send: Callable[[dict], None]):
        self._send = send
        self._ids = itertools.count(1)
        self._waiting: dict[int, tuple[str, asyncio.Future]] = {}
        # Whether the extension knows of `tabctl page`.
        self.is_signed = False

    def tell(self, message: dict) -> None:
        """Send what wants no reply."""
        self._send(message)

    def take_id(self) -> int:
        return next(self._ids)

    async def ask(
        self,
        command: str,
        args: dict,
        *,
        timeout: float,
        request_id: int | None = None,
    ):
        """Send one request and return the extension's reply to it."""
        if request_id is None:
            request_id = self.take_id()
        reply = asyncio.get_running_loop().create_future()
        self._waiting[request_id] = (command, reply)
        try:
            self._send({"id": request_id, "cmd": command, "args": args})
            return await asyncio.wait_for(reply, timeout)
        finally:
            self._waiting.pop(request_id, None)

    def settle(self, message: dict, *, is_signed: bool = False) -> None:
        """Hand a reply from the extension to the request it answers.
        For `tabctl page` only a signed one will do."""
        command, reply = self._waiting.get(message.get("id"), ("", None))
        if reply is None or reply.done():
            return
        if is_signed or not command.startswith(PAGE_PREFIX):
            reply.set_result(message)


class PageLog:
    """Writes `tabctl page` commands down (pagelog.py), each under the
    host's process and the number of its request."""

    def __init__(self, path: Path, instance: str | None):
        self._path = path
        self._instance = {"firefox": instance} if instance else {}
        self._callers: dict[int, dict] = {}

    def expect(self, request_id: int, caller: dict) -> None:
        """Take entries for a request that the extension now gets."""
        self._callers[request_id] = caller

    def begin(self, request_id: object, entry: dict) -> None:
        """Write what the extension is about to do for a request."""
        if request_id not in self._callers:
            raise LateError("the command has already been answered")
        self._write(request_id, {**entry, **self._callers[request_id]})

    def end(self, request_id: int, entry: dict | None) -> None:
        """Write how a request ended, and take no more entries for it.
        None is for one more look of a wait, which has its entry."""
        self._callers.pop(request_id, None)
        if entry is not None:
            self._write(request_id, entry)

    def switch(self, *, is_on: bool, missed: int | None = None) -> None:
        """Write that the user has switched agents on or off, and how
        many entries before this one could not be written."""
        entry = {"command": f"switched {'on' if is_on else 'off'}"}
        self._write(0, entry | ({"missed": missed} if missed else {}))

    def _write(self, request_id: object, entry: dict) -> None:
        now = datetime.now().astimezone()
        own = {"id": f"{os.getpid()}-{request_id}", **self._instance}
        write_entry(self._path, {**entry, **own}, now)


def find_peer(writer: asyncio.StreamWriter) -> int:
    """The process at the other end of a connection to the socket."""
    peer = writer.get_extra_info("socket").getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, PEER.size
    )
    pid, _, _ = PEER.unpack(peer)
    return pid


def refuse_constant(name: str):
    """NaN and Infinity are no JSON, and Firefox hangs up on them."""
    raise ValueError(f"{name} is not JSON")


async def answer_request(
    relay: Relay, line: bytes, *, timeout: float, log: PageLog, pid: int
):
    """The reply to one request line from the CLI."""
    try:
        request = json.loads(line, parse_constant=refuse_constant)
        command, args = request["cmd"], request.get("args", {})
        is_page = command.startswith(PAGE_PREFIX)
        caller = describe_caller(request.get("caller"), pid)
    except (AttributeError, ValueError, KeyError, TypeError) as error:
        return {"ok": False, "error": f"bad request: {error!r}"}
    if is_page and not relay.is_signed:
        error = "the tabctl extension in Firefox is older than `tabctl page`"
        return {"ok": False, "error": error}
    request_id = relay.take_id()
    if is_page:
        timeout = max(timeout, PAGE_TIMEOUT_S)
        log.expect(request_id, caller)
    result = "failed"
    try:
        reply = await relay.ask(
            command, args, timeout=timeout, request_id=request_id
        )
    except TimeoutError:
        result = "unclear"
        error = f"Firefox did not answer within {timeout:g} s"
        error += warn_of_effect(command)
        reply = {"ok": False, "error": error}
    except OSError as error:
        reply = {"ok": False, "error": f"cannot reach Firefox: {error}"}
    except ValueError as error:
        reply = {"ok": False, "error": f"bad request: {error}"}
    if is_page:
        unsaid = {"result": result, "said": reply.get("error")}
        try:
            log.end(request_id, reply.pop("log", unsaid))
        except LogError as error:
            relay.tell({"logProblem": str(error), "isMissed": True})
    return reply


async def ask_extension(
    relay: Relay, command: str, args: dict, *, timeout: float
):
    """The result of one request; ExtensionError if it failed."""
    reply = await relay.ask(command, args, timeout=timeout)
    if not reply.get("ok"):
        raise ExtensionError(reply.get("error", "no reason given"))
    return reply.get("result")


def take_event(message: dict, moved: asyncio.Queue) -> None:
    """Queue the tab of a url event; ignore anything else."""
    tab_id = message.get("tabId")
    if message.get("event") == "url" and isinstance(tab_id, int):
        moved.put_nowait(tab_id)


async def group_tabs(
    relay: Relay, tab_ids: set[int], rules_path: Path, *, timeout: float
) -> None:
    """Put these tabs in their rules' groups, if there are rules."""
    if not rules_path.exists():
        return
    rules = read_rules(rules_path)
    raw = await ask_extension(relay, "list", {}, timeout=timeout)
    for step in plan_tab_steps(parse_listing(raw), rules, tab_ids):
        await ask_extension(relay, *step_request(step), timeout=timeout)


async def group_moved_tabs(
    relay: Relay, moved: asyncio.Queue, rules_path: Path, *, timeout: float
) -> None:
    """Group the queued tabs, a batch at a time, for as long as it runs.

    One batch at a time, so two tabs for a new group make one group.
    """
    while True:
        tab_ids = {await moved.get()}
        while not moved.empty():
            tab_ids.add(moved.get_nowait())
        try:
            await group_tabs(relay, tab_ids, rules_path, timeout=timeout)
        except (ExtensionError, OSError, TimeoutError, ValueError) as error:
            sys.stderr.write(
                f"tabctl native-host: grouping tabs {sorted(tab_ids)}: "
                f"{error}\n"
            )


def claim_socket(path: Path) -> socket.socket:
    """A socket listening at path, for this user only.

    A socket file left by a host that died is replaced. Raises
    HostRunningError when a live host answers there.
    """
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.exists():
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            try:
                probe.connect(str(path))
            except (ConnectionRefusedError, FileNotFoundError):
                path.unlink(missing_ok=True)
            else:
                raise HostRunningError(
                    f"a tabctl host already listens at {path}"
                )
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(path))
    path.chmod(0o600)
    listener.listen()
    return listener


def send_native(channel: Channel, message: dict) -> None:
    """Send message to the extension, signed if it concerns agents."""
    # An extension from before agents knows no signed messages, and gets
    # none: it never switches agents on.
    is_plain = "hello" in message or (
        "cmd" in message and not message["cmd"].startswith(PAGE_PREFIX)
    )
    if "fill" in message:
        message = {**message, "fill": channel.hide(message["fill"])}
    # Checked before it is sealed, which counts it as sent. A sealed
    # message is JSON within JSON.
    size = len(json.dumps(message if is_plain else json.dumps(message)))
    if size > FRAME_LIMIT:
        raise ValueError(f"{size} bytes are too many for one message")
    out = message if is_plain else channel.seal(message)
    sys.stdout.buffer.write(encode_native(out))
    sys.stdout.buffer.flush()


def heed_signed(
    message: dict,
    *,
    relay: Relay,
    vault: Vault,
    log: PageLog,
    send: Callable[[dict], None],
) -> None:
    """Act on what the extension has signed."""
    relay.is_signed = True
    event = message.get("event")
    if event == "log":
        request_id = message.get("request")
        try:
            log.begin(request_id, message["entry"])
        except LateError:
            # Without a record agents go on, but not with what the agent
            # may have done again since.
            send({"logged": request_id, "isLate": True})
        except LogError as error:
            send({"logged": request_id, "error": str(error)})
        else:
            send({"logged": request_id})
    elif event == "agents":
        problem = None
        try:
            log.switch(
                is_on=message.get("on") is True, missed=message.get("missed")
            )
        except LogError as error:
            problem = str(error)
        send({"logProblem": problem})
        vault.heed(message)
    elif event == "login":
        vault.heed(message)
    elif event is None:
        relay.settle(message, is_signed=True)


async def run_host(
    path: Path, *, rules_path: Path, timeout: float = REPLY_TIMEOUT_S
) -> None:
    """Relay requests on the socket at path until Firefox lets go, and
    group tabs by the rules at rules_path as their addresses change."""
    close_memory()
    loop = asyncio.get_running_loop()
    from_firefox = asyncio.StreamReader()
    await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(from_firefox), sys.stdin.buffer
    )

    channel = Channel()
    send = partial(send_native, channel)
    relay = Relay(send)
    moved: asyncio.Queue[int] = asyncio.Queue()
    vault = Vault(send)
    log = PageLog(find_log(), os.environ.get("TABCTL_INSTANCE"))

    async def serve(reader, writer):
        try:
            line = await reader.readline()
            reply = await answer_request(
                relay, line, timeout=timeout, log=log, pid=find_peer(writer)
            )
            writer.write(json.dumps(reply).encode() + b"\n")
            await writer.drain()
        finally:
            writer.close()

    async def read_firefox():
        while True:
            try:
                message = await read_native(from_firefox)
            except asyncio.IncompleteReadError:
                return
            if "sealed" in message:
                known = channel.unseal(message)
                if known is not None:
                    heed_signed(
                        known, relay=relay, vault=vault, log=log, send=send
                    )
            elif "event" in message:
                take_event(message, moved)
            else:
                relay.settle(message)

    server = await asyncio.start_unix_server(
        serve, sock=claim_socket(path), limit=REQUEST_LIMIT
    )
    stop = asyncio.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stop.set)
    send({"hello": __version__, "key": channel.key})
    tasks = {
        asyncio.create_task(read_firefox()),
        asyncio.create_task(
            group_moved_tabs(relay, moved, rules_path, timeout=timeout)
        ),
        asyncio.create_task(stop.wait()),
    }
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        vault.close()
        for task in tasks:
            task.cancel()
        server.close()
        path.unlink(missing_ok=True)
