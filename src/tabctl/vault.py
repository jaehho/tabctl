"""The user's saved logins, held in the native host's memory.

They come from rbw, a command-line client for Bitwarden, once, when the
user switches agents on (extension/agents.js), and are wiped when he
switches them off. A process of its own reads them, so that what Python
leaves behind of a password goes with that process: it writes a line of
JSON that says whose the logins are, then the passwords, which the host
reads straight into memory that is kept out of swap.

No password is in an error, a log or a command line here.
"""

import asyncio
import base64
import contextlib
import ctypes
import hashlib
import hmac
import json
import mmap
import re
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HTTPS_PORT = 443
SCHEME_PORTS = {"https": HTTPS_PORT, "http": HTTPS_PORT}
# Bitwarden's kinds of address match that name no host: a regular
# expression, and "never".
NO_ADDRESS = (4, 5)
HOST_NAME = re.compile(r"[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?")
LOCK_TIMEOUT_S = 5

PR_SET_PDEATHSIG = 1
PR_SET_DUMPABLE = 4


class VaultError(Exception):
    """Why no login can be given, in words for agent and user."""


@dataclass(frozen=True)
class Secret:
    """Where a password lies in the locked memory."""

    start: int
    end: int


@dataclass(frozen=True)
class Login:
    """A saved login; its places are the hosts and ports it is for."""

    user: str
    places: frozenset[tuple[str, int]]
    password: Secret | None
    totp: Secret | None


# --- Which login is for which page ---


def parse_place(address: str) -> tuple[str, int] | None:
    """The host and port of a saved address, as an https page has them;
    None for one that names no website.

    Without a scheme, or with http and no port, it is taken for https.
    """
    address = address.strip()
    if "://" not in address:
        address = f"https://{address}"
    try:
        url = urlsplit(address)
        host, port = url.hostname, url.port
    except ValueError:
        return None
    if url.scheme not in SCHEME_PORTS or not host:
        return None
    host = as_ascii(host)
    if host is None:
        return None
    return host, port or SCHEME_PORTS[url.scheme]


def as_ascii(host: str) -> str | None:
    """host as a page's address has it; None when that is not certain.

    Python knows only the older rules for names in other scripts, which
    turn some, such as those with ß, into another site's name.
    """
    host = host.lower()
    if ":" in host:
        return host
    try:
        written = host.encode("idna").decode()
        is_same = written == host or written.encode().decode("idna") == host
    except UnicodeError:
        return None
    return written if is_same and HOST_NAME.fullmatch(written) else None


def pick_login(logins: list[Login], origin: str, user: str | None) -> Login:
    """The one login saved for exactly this origin, or for this user of
    it. Raises VaultError when there is none, or more than one."""
    place = parse_place(origin) if origin.startswith("https://") else None
    here = [login for login in logins if place and place in login.places]
    if not here:
        raise VaultError(f"no login is saved for {origin}")
    users = list(dict.fromkeys(login.user for login in here))
    named = ", ".join(json.dumps(u, ensure_ascii=False) for u in users)
    if user is not None:
        here = [login for login in here if login.user == user]
        if not here:
            raise VaultError(
                f"no login for {user!r} is saved for {origin}, only {named}"
            )
    elif len(users) > 1:
        raise VaultError(
            f"several logins are saved for {origin}: name one with --user: "
            f"{named}"
        )
    if len(here) > 1:
        raise VaultError(
            f"{len(here)} logins with the user name {here[0].user!r} are "
            f"saved for {origin}: only the user can say which one counts"
        )
    return here[0]


# --- One-time codes ---

STEAM_LETTERS = "23456789BCDFGHJKMNPQRTVWXY"


def make_code(saved: str, now: float) -> str:
    """The one-time code at `now` for what is saved with a login: a
    base32 key, or an otpauth: or steam: address (RFC 6238).

    Raises VaultError, without the key, when it is none of these.
    """
    key, algorithm, digits, period = saved, "sha1", 6, 30
    is_steam = saved.startswith("steam://")
    try:
        if is_steam:
            key = saved.removeprefix("steam://")
        elif saved.startswith("otpauth://"):
            url = urlsplit(saved)
            period = {"totp": period}[url.netloc]
            given = {k.lower(): v[0] for k, v in parse_qs(url.query).items()}
            key = given["secret"]
            algorithm = given.get("algorithm", algorithm).lower()
            digits = int(given.get("digits", digits))
            period = int(given.get("period", period))
            is_steam = given.get("encoder") == "steam"
        key = re.sub(r"[\s=-]", "", key).upper()
        raw_key = base64.b32decode(key + "=" * (-len(key) % 8))
        count = int(now // period).to_bytes(8)
        digest = hmac.digest(raw_key, count, getattr(hashlib, algorithm))
    except (ValueError, KeyError, AttributeError, ZeroDivisionError):
        # Not from the error, which may quote the key.
        raise VaultError(
            "the key for one-time codes saved with this login cannot be used"
        ) from None
    at = digest[-1] & 0xF
    number = int.from_bytes(digest[at : at + 4]) & 0x7FFFFFFF
    if not is_steam:
        return str(number % 10**digits).zfill(digits)
    letters = []
    for _ in range(5):
        number, letter = divmod(number, len(STEAM_LETTERS))
        letters.append(STEAM_LETTERS[letter])
    return "".join(letters)


# --- Memory that stays here ---


def close_memory() -> None:
    """Keep the user's other programs from reading this process."""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        sys.stderr.write("tabctl native-host: cannot close its memory\n")


class LockedMemory:
    """Memory that the system does not write to swap."""

    def __init__(self, size: int):
        self._map = mmap.mmap(
            -1, max(size, 1), flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS
        )
        libc = ctypes.CDLL(None, use_errno=True)
        start = ctypes.c_char.from_buffer(self._map)
        address = ctypes.c_void_p(ctypes.addressof(start))
        # A view that stays would keep the memory from being closed.
        del start
        if libc.mlock(address, ctypes.c_size_t(len(self._map))) != 0:
            self._map.close()
            raise VaultError("the system does not let tabctl lock memory")

    def fill_from(self, source, size: int) -> None:
        """Read size bytes from the unbuffered file `source` into it."""
        with memoryview(self._map) as view:
            done = 0
            while done < size:
                count = source.readinto(view[done:size])
                if not count:
                    raise VaultError("the logins could not be read to the end")
                done += count

    def read(self, secret: Secret) -> str:
        return self._map[secret.start : secret.end].decode()

    def wipe(self) -> None:
        self._map[:] = bytes(len(self._map))
        self._map.close()


# --- Reading them from rbw, in a process of its own ---


def run_rbw(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["rbw", *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )


def explain_failure(done: subprocess.CompletedProcess, doing: str) -> str:
    """What rbw said, which for these commands holds no password."""
    said = done.stderr.decode(errors="replace").strip().splitlines()
    return f"rbw could not {doing}" + (f": {said[-1]}" if said else "")


def read_rbw() -> tuple[list[dict], int]:
    """The logins that rbw has with an address, and how many of them it
    did not give. Raises VaultError when it gives none at all."""
    listed = run_rbw("list", "--raw")
    if listed.returncode != 0:
        raise VaultError(explain_failure(listed, "list the logins"))
    ids = [e["id"] for e in json.loads(listed.stdout) if e.get("uris")]
    entries = []
    for entry_id in ids:
        got = run_rbw("get", "--raw", entry_id)
        if got.returncode == 0:
            entries.append(json.loads(got.stdout)["data"])
    return entries, len(ids) - len(entries)


def find_places(entry: Mapping) -> list[tuple[str, int]]:
    places = [
        parse_place(uri["uri"])
        for uri in entry.get("uris") or []
        if uri.get("uri") and uri.get("match_type") not in NO_ADDRESS
    ]
    return [place for place in places if place is not None]


def pack_logins(entries: list[dict]) -> tuple[list[dict], bytes]:
    """What may be known of each login, and all passwords in a row,
    which the first names by where they start and end.

    Entries with one user name, password and key are one login.
    """
    places_of: dict[tuple, dict[tuple[str, int], None]] = {}
    for entry in entries:
        parts = (entry.get(k) for k in ("username", "password", "totp"))
        found = dict.fromkeys(find_places(entry))
        if found:
            places_of.setdefault(tuple(parts), {}).update(found)
    known, secrets = [], bytearray()

    def pack(text: str | None) -> tuple[int, int] | None:
        if not text:
            return None
        start = len(secrets)
        secrets.extend(text.encode())
        return start, len(secrets)

    for (user, password, totp), places in places_of.items():
        known.append(
            {
                "user": user or "",
                "places": list(places),
                "password": pack(password),
                "totp": pack(totp),
            }
        )
    return known, bytes(secrets)


def end_with(command: str) -> None:
    """Run an rbw command that has nothing to say, if it can be."""
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        subprocess.run(
            ["rbw", command],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=LOCK_TIMEOUT_S,
        )


def write_logins(out) -> None:
    """Read the logins from rbw and write them to the file `out`: a
    line of JSON, then the passwords. If rbw was locked, it is again."""
    if shutil.which("rbw") is None:
        raise VaultError("rbw, the Bitwarden client it needs, is missing")
    was_locked = run_rbw("unlocked").returncode != 0
    is_asking = False
    try:
        if was_locked:
            is_asking = True
            unlocked = run_rbw("unlock")
            is_asking = False
            if unlocked.returncode != 0:
                raise VaultError(explain_failure(unlocked, "be unlocked"))
        entries, missed = read_rbw()
        known, secrets = pack_logins(entries)
        head = {"logins": known, "missed": missed, "size": len(secrets)}
        out.write(json.dumps(head).encode() + b"\n" + secrets)
        out.flush()
    finally:
        if was_locked:
            # The window that asks belongs to rbw-agent and outlives
            # `unlock`. What is typed there later would unlock the vault
            # with no time limit, so that agent is ended; `lock` starts
            # another.
            if is_asking:
                end_with("stop-agent")
            end_with("lock")


def quit_once(*_) -> None:
    """Exit on the first signal and heed no other: one comes for each of
    the host's threads that ends, and would break off locking rbw."""
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    sys.exit(1)


def run_reader() -> None:
    """The reading process: write the logins, or why there are none, to
    standard output. It ends with the host, and still locks rbw."""
    signal.signal(signal.SIGTERM, quit_once)
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM, 0, 0, 0)
    close_memory()
    out = sys.stdout.buffer
    try:
        write_logins(out)
    except VaultError as error:
        out.write(json.dumps({"failed": str(error)}).encode() + b"\n")
    except (OSError, ValueError, LookupError, TypeError, AttributeError) as e:
        # Only its kind: the error itself may quote what was read.
        reason = f"reading them from rbw failed ({type(e).__name__})"
        out.write(json.dumps({"failed": reason}).encode() + b"\n")


READER = """
import sys
sys.path.insert(0, sys.argv[1])
from tabctl.vault import run_reader
run_reader()
"""


def read_line(source) -> bytes:
    """The first line of an unbuffered file, and nothing after it."""
    line = bytearray()
    while (char := source.read(1)) not in (b"\n", b""):
        line += char
    return bytes(line)


def take_logins(source) -> tuple[list[Login], int, LockedMemory]:
    """The logins that a reading process writes to `source`, how many it
    could not read, and the memory with their passwords."""
    line = read_line(source)
    if not line:
        raise VaultError("reading them was broken off")
    head = json.loads(line)
    if "failed" in head:
        raise VaultError(head["failed"])
    memory = LockedMemory(head["size"])
    try:
        memory.fill_from(source, head["size"])
    except BaseException:
        memory.wipe()
        raise
    logins = [
        Login(
            user=known["user"],
            places=frozenset((host, port) for host, port in known["places"]),
            password=known["password"] and Secret(*known["password"]),
            totp=known["totp"] and Secret(*known["totp"]),
        )
        for known in head["logins"]
    ]
    return logins, head["missed"], memory


# --- The host's side ---


class Vault:
    """The logins for as long as agents are switched on.

    `tell` sends a message to the extension. What it learns of the
    logins without asking is their number.
    """

    def __init__(self, tell: Callable[[dict], None]):
        self._tell = tell
        self._logins: list[Login] = []
        self._memory: LockedMemory | None = None
        self._loading: asyncio.Task | None = None

    def heed(self, message: dict) -> None:
        """Act on the extension's word that agents were switched on or
        off, or that it wants a login."""
        if message.get("event") == "agents":
            self.close()
            if message.get("on") is True:
                self._tell({"vault": {"state": "loading"}})
                self._loading = asyncio.create_task(self._load())
        elif message.get("event") == "login":
            self._answer(message)

    def close(self) -> None:
        """Forget the logins, or stop reading them."""
        if self._loading is not None:
            self._loading.cancel()
            self._loading = None
        self._logins = []
        if self._memory is not None:
            self._memory.wipe()
            self._memory = None

    async def _load(self) -> None:
        reader = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                READER,
                str(Path(__file__).resolve().parent.parent),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            bufsize=0,
        )
        taking = asyncio.create_task(
            asyncio.to_thread(take_logins, reader.stdout)
        )
        try:
            logins, missed, memory = await asyncio.shield(taking)
        except asyncio.CancelledError:
            reader.terminate()
            taking.add_done_callback(drop_logins)
            raise
        except (VaultError, OSError, ValueError, KeyError) as error:
            known = isinstance(error, VaultError)
            reason = str(error) if known else "they could not be read"
            self._tell({"vault": {"state": "failed", "reason": reason}})
            return
        finally:
            # It may still be locking rbw.
            asyncio.get_running_loop().run_in_executor(None, reader.wait)
        self._logins, self._memory = logins, memory
        self._tell(
            {
                "vault": {
                    "state": "ready",
                    "count": len(logins),
                    "missed": missed,
                }
            }
        )

    def _answer(self, message: dict) -> None:
        reply = {"login": message.get("id")}
        try:
            fill = self._fill(
                message["origin"], message.get("user"), message["wants"]
            )
            self._tell({**reply, "fill": fill})
        except VaultError as error:
            self._tell({**reply, "error": str(error)})

    def _fill(self, origin: str, user: str | None, wants: list[str]) -> dict:
        """The parts of the login for origin that `wants` names, with
        its user name in any case."""
        if self._memory is None:
            raise VaultError("the logins are not there")
        login = pick_login(self._logins, origin, user)
        fill = {"user": login.user}
        if "password" in wants:
            if login.password is None:
                raise VaultError(f"the login for {origin} has no password")
            fill["password"] = self._memory.read(login.password)
        if "code" in wants:
            if login.totp is None:
                raise VaultError(
                    f"no key for one-time codes is saved with the login for "
                    f"{origin}: a code that comes by text or mail is for the "
                    "user to type"
                )
            fill["code"] = make_code(
                self._memory.read(login.totp), time.time()
            )
        return fill


def drop_logins(taking: asyncio.Task) -> None:
    """Wipe what was still being read when it was no longer wanted."""
    if not taking.cancelled() and taking.exception() is None:
        _, _, memory = taking.result()
        memory.wipe()
