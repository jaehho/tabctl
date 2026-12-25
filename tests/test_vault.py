"""The user's logins in the host's memory, with a made-up vault.

A stub stands in for rbw, so no real vault is asked or unlocked.
"""

import json
import os
import socket
import tempfile
import time
import unittest
from base64 import b32encode
from pathlib import Path

from tabctl.vault import (
    Login,
    VaultError,
    make_code,
    pack_logins,
    parse_place,
    pick_login,
)
from tests.scratch_host import ScratchHost, read_frame

NEVER = 5
SECRETS = ("pw-shop-1", "pw-bank-Ann", "pw-bank-Bob", "JBSWY3DPEHPK3PXP")


def make_entry(user, password, *uris, totp=None):
    return {
        "username": user,
        "password": password,
        "totp": totp,
        "uris": [
            {"uri": u, "match_type": None} if isinstance(u, str) else u
            for u in uris
        ],
    }


ENTRIES = {
    "1": make_entry("ann", SECRETS[0], "https://shop.example/login"),
    "2": make_entry("Ann", SECRETS[1], "bank.example", totp=SECRETS[3]),
    "3": make_entry("Bob", SECRETS[2], "https://bank.example"),
}

# rbw as far as tabctl uses it: each call is written to `calls`, and the
# vault is open while the file `open` is there.
STUB = """#!/usr/bin/python3 -I
import json, os, pathlib, sys, time
home = pathlib.Path({home!r})
entries = json.loads((home / "entries").read_text())
args = sys.argv[1:]
with (home / "calls").open("a") as calls:
    calls.write(" ".join(args) + chr(10))
is_open = home / "open"
if args == ["unlocked"]:
    sys.exit(0 if is_open.exists() else 1)
stopped = home / "stopped"
if args == ["stop-agent"]:
    is_open.unlink(missing_ok=True)
    stopped.touch()
elif args == ["unlock"]:
    stopped.unlink(missing_ok=True)
    # The window is the agent's, and outlives the command that asked for it.
    agent = os.fork()
    if agent == 0:
        os.setsid()
        while (home / "asking").exists():
            time.sleep(0.05)
        if not (home / "cancelled").exists() and not stopped.exists():
            is_open.touch()
        os._exit(0)
    os.waitpid(agent, 0)
    if (home / "cancelled").exists():
        sys.exit("rbw unlock: failed: pinentry cancelled")
elif args == ["lock"]:
    is_open.unlink(missing_ok=True)
elif not is_open.exists():
    sys.exit("locked")
elif args == ["list", "--raw"]:
    print(json.dumps([
        {{"id": i, "type": "Login", "uris": [u["uri"] for u in e["uris"]]}}
        for i, e in entries.items()]))
elif args[:2] == ["get", "--raw"]:
    print(json.dumps({{"id": args[2], "data": entries[args[2]]}}))
else:
    sys.exit("unknown")
"""


class Places(unittest.TestCase):
    def test_what_host_and_port_a_saved_address_is_for(self):
        for address, place in (
            ("https://a.example/login?x=1", ("a.example", 443)),
            ("https://A.Example:8443", ("a.example", 8443)),
            ("a.example", ("a.example", 443)),
            ("a.example:8443/x", ("a.example", 8443)),
            ("http://a.example/", ("a.example", 443)),
            ("http://a.example:5000/", ("a.example", 5000)),
            ("https://[::1]:8443/", ("::1", 8443)),
            ("https://bücher.example", ("xn--bcher-kva.example", 443)),
            # Python would make it strasse.example, another site.
            ("https://straße.example", None),
            ("androidapp://com.example", None),
            ("https://", None),
            ("https://a.example:port", None),
            ("https://.*\\.example/", None),
        ):
            with self.subTest(address=address):
                self.assertEqual(parse_place(address), place)


def make_login(user, *places):
    return Login(user, frozenset(places), None, None)


class PickLogin(unittest.TestCase):
    logins = (
        make_login("ann", ("a.example", 443)),
        make_login("bob", ("a.example", 443), ("b.example", 8443)),
    )

    def pick(self, origin, user=None):
        return pick_login(list(self.logins), origin, user).user

    def test_only_the_very_host_and_port(self):
        self.assertEqual(self.pick("https://b.example:8443"), "bob")
        for origin in (
            "https://b.example",
            "https://www.b.example:8443",
            "https://example",
            "http://b.example:8443",
            "https://b.example.evil.example:8443",
        ):
            with (
                self.subTest(origin=origin),
                self.assertRaisesRegex(VaultError, "no login is saved"),
            ):
                self.pick(origin)

    def test_several_need_a_name(self):
        with self.assertRaisesRegex(VaultError, '--user: "ann", "bob"'):
            self.pick("https://a.example")
        self.assertEqual(self.pick("https://a.example", "bob"), "bob")
        with self.assertRaisesRegex(VaultError, "only"):
            self.pick("https://a.example", "eve")

    def test_one_login_saved_twice_is_one(self):
        known, _ = pack_logins(
            [
                make_entry("ann", "same", "https://a.example"),
                make_entry("ann", "same", "https://b.example"),
                make_entry("ann", "other", "https://c.example"),
                make_entry(
                    "ann",
                    "never",
                    {"uri": "https://d.example", "match_type": NEVER},
                ),
            ]
        )
        self.assertEqual([len(k["places"]) for k in known], [2, 1])


class Codes(unittest.TestCase):
    def test_the_vectors_of_rfc_6238(self):
        for algorithm, size, codes in (
            ("SHA1", 20, ("94287082", "07081804", "65353130")),
            ("SHA256", 32, ("46119246", "68084774", "77737706")),
            ("SHA512", 64, ("90693936", "25091201", "47863826")),
        ):
            key = b32encode((b"1234567890" * 7)[:size]).decode()
            saved = (
                f"otpauth://totp/x?secret={key}&digits=8&algorithm={algorithm}"
            )
            made = [
                make_code(saved, now) for now in (59, 1111111109, 20000000000)
            ]
            self.assertEqual(tuple(made), codes, algorithm)

    def test_a_bare_key_as_people_write_it(self):
        key = b32encode(b"12345678901234567890").decode()
        spaced = " ".join(key[i : i + 4] for i in range(0, 32, 4)).lower()
        self.assertEqual(make_code(spaced, 59), "287082")

    def test_an_error_does_not_quote_the_key(self):
        for saved in ("not a key!", "otpauth://hotp/x?secret=ABCDEFGH"):
            with self.assertRaises(VaultError) as caught:
                make_code(saved, 0)
            self.assertNotIn("not a key", str(caught.exception))
            self.assertNotIn("ABCD", str(caught.exception))
            self.assertIsNone(caught.exception.__cause__)

    def test_a_steam_code_has_five_letters(self):
        self.assertRegex(make_code("steam://JBSWY3DPEHPK3PXP", 59), r"^\w{5}$")


class HostVault(unittest.TestCase):
    """The host as Firefox runs it, with the stub on its PATH."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        (self.home / "entries").write_text(json.dumps(ENTRIES))
        stub = self.home / "rbw"
        stub.write_text(STUB.format(home=str(self.home)))
        stub.chmod(0o700)

    def start_host(self, path: str | None = None) -> ScratchHost:
        env = {
            **os.environ,
            "PATH": path or f"{self.home}:{os.environ['PATH']}",
            "XDG_RUNTIME_DIR": str(self.home),
            "XDG_CONFIG_HOME": str(self.home),
        }
        log = self.home / "log.jsonl"
        log.touch()
        host = ScratchHost(log, env, python="/usr/bin/python3")
        self.addCleanup(host.__exit__, None, None, None)
        self.addCleanup(host.kill)
        self.assertIn("hello", host.hear())
        return host

    def switch(self, host, *, on: bool = True) -> dict:
        """What the host says of its logins once they are read."""
        host.say({"event": "agents", "on": on})
        self.assertEqual(host.hear(), {"logProblem": None, "isMissed": False})
        if not on:
            return {}
        self.assertEqual(host.hear()["vault"]["state"], "loading")
        return host.hear()["vault"]

    def ask(self, host, origin, *wants, user=None) -> dict:
        question = {"id": 7, "origin": origin, "user": user, "wants": wants}
        host.say({"event": "login", **question})
        answer = host.hear()
        self.assertEqual(answer.pop("login"), 7)
        return answer

    def calls(self) -> list[str]:
        calls = self.home / "calls"
        return calls.read_text().splitlines() if calls.exists() else []

    def wait_until(self, check) -> None:
        end = time.monotonic() + 5
        while not check():
            self.assertLess(time.monotonic(), end)
            time.sleep(0.02)

    def test_reads_them_once_and_locks_rbw_again(self):
        host = self.start_host()
        vault = self.switch(host)
        self.assertEqual(
            vault,
            {
                "state": "ready",
                "count": 3,
                "missed": 0,
            },
        )
        self.wait_until(lambda: not (self.home / "open").exists())
        before = self.calls()
        self.assertEqual(
            self.ask(host, "https://shop.example", "user", "password"),
            {"fill": {"user": "ann", "password": SECRETS[0]}},
        )
        fill = self.ask(host, "https://bank.example", "code", user="Ann")
        self.assertRegex(fill["fill"]["code"], r"^\d{6}$")
        self.assertEqual(self.calls(), before, "rbw was asked again")

    def test_leaves_a_vault_open_that_was_open(self):
        (self.home / "open").touch()
        self.assertEqual(self.switch(self.start_host())["state"], "ready")
        self.assertNotIn("lock", self.calls())

    def test_nothing_is_there_before_nor_after(self):
        host = self.start_host()
        gone = {"error": "the logins are not there"}
        self.assertEqual(self.ask(host, "https://shop.example", "user"), gone)
        self.switch(host)
        self.switch(host, on=False)
        self.assertEqual(self.ask(host, "https://shop.example", "user"), gone)

    def test_cancelling_or_no_rbw_says_why(self):
        (self.home / "cancelled").touch()
        vault = self.switch(self.start_host())
        self.assertEqual(vault["state"], "failed")
        self.assertIn("pinentry cancelled", vault["reason"])

    def test_without_rbw_says_so(self):
        vault = self.switch(self.start_host(path="/nonexistent"))
        self.assertIn("rbw, the Bitwarden client", vault["reason"])

    def start_asking(self) -> ScratchHost:
        """A host whose rbw is asking for the master password."""
        (self.home / "asking").touch()
        host = self.start_host()
        host.say({"event": "agents", "on": True})
        host.hear()
        host.hear()
        self.wait_until(lambda: "unlock" in self.calls())
        return host

    def answer_too_late(self):
        """Type the master password in the window left open."""
        self.wait_until(lambda: {"lock", "stop-agent"} & set(self.calls()))
        time.sleep(0.2)
        (self.home / "asking").unlink()
        time.sleep(0.3)

    def test_switching_off_while_he_is_asked_leaves_rbw_locked(self):
        self.start_asking().say({"event": "agents", "on": False})
        self.answer_too_late()
        self.assertFalse((self.home / "open").exists())

    def test_firefox_ending_while_he_is_asked_leaves_rbw_locked(self):
        self.start_asking().kill()
        self.answer_too_late()
        self.assertFalse((self.home / "open").exists())

    def test_the_socket_gets_no_login(self):
        """A line on the socket reaches the extension only as a request
        with a command, whatever else it holds."""
        host = self.start_host()
        self.switch(host)

        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
            cli.connect(str(self.home / "tabctl" / "host.sock"))
            line = {
                "event": "login",
                "id": 1,
                "origin": "https://shop.example",
                "wants": ["password"],
                "vault": {"state": "ready"},
                "cmd": "x",
            }
            cli.sendall(json.dumps(line).encode() + b"\n")
            request = host.hear()
        self.assertEqual(request.keys(), {"id", "cmd", "args"})

    def test_a_password_is_hidden_in_the_pipe(self):
        host = self.start_host()
        self.switch(host)
        host.say(
            {
                "event": "login",
                "id": 1,
                "origin": "https://bank.example",
                "user": "Ann",
                "wants": ["password"],
            }
        )
        raw = json.dumps(read_frame(host.stdout))
        self.assertIn("hidden", raw)
        self.assertFalse(any(s in raw for s in SECRETS), raw)

    def test_an_unsigned_question_gets_no_login(self):
        host = self.start_host()
        host.say_plain({"event": "agents", "on": True})
        host.stdin.close()
        self.assertEqual(host.wait(10), 0)
        self.assertEqual(self.calls(), [])

    def test_no_password_in_the_error_output(self):
        host = self.start_host()
        self.switch(host)
        for user in ("Ann", "nobody", None):
            answer = self.ask(
                host, "https://bank.example", "password", user=user
            )
            if "error" in answer:
                self.assertFalse(any(s in answer["error"] for s in SECRETS))
        host.stdin.close()
        self.assertEqual(host.wait(10), 0)
        self.assertEqual(host.stderr.read(), b"")

    def test_its_memory_is_closed(self):
        host = self.start_host()
        self.switch(host)
        for file in ("mem", "environ", "maps"):
            with self.subTest(file=file), self.assertRaises(PermissionError):
                Path(f"/proc/{host.pid}/{file}").read_bytes()
        locked = Path(f"/proc/{host.pid}/status").read_text()
        self.assertNotIn("VmLck:\t       0 kB", locked)


if __name__ == "__main__":
    unittest.main()
