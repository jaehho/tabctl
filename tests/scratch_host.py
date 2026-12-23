"""The native host with a record on a scratch file, and the extension's
side of its signed channel.

Only root can make a file append-only, so a scratch host is told that
its file is. As a script it runs that host: scratch_host.py LOG ARGS.
"""

import hmac
import json
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
if __name__ == "__main__":
    sys.path.insert(0, str(SRC))

from tabctl import cli, host, pagelog  # noqa: E402
from tabctl.host import LENGTH, encode_native  # noqa: E402


def read_frame(stream) -> dict:
    (size,) = LENGTH.unpack(stream.read(LENGTH.size))
    return json.loads(stream.read(size))


class ScratchHost(subprocess.Popen):
    """A host process, spoken to as the extension does."""

    def __init__(self, log: Path, env: dict, *, python: str = sys.executable):
        super().__init__(
            [python, __file__, str(log), "native-host", "manifest", "id"],
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.key = b""
        self.sent = 0

    def say_plain(self, message: dict) -> None:
        self.stdin.write(encode_native(message))
        self.stdin.flush()

    def sign(self, text: str) -> bytes:
        return hmac.digest(self.key, text.encode(), "sha256")

    def seal(self, message: dict) -> dict:
        self.sent += 1
        body = json.dumps(message)
        mac = self.sign(f"extension {self.sent} {body}").hex()
        return {"n": self.sent, "sealed": body, "mac": mac}

    def say(self, message: dict) -> None:
        self.say_plain(self.seal(message))

    def hear(self) -> dict:
        """The host's next message, which must be signed unless it is
        its hello or one for the commands that are not about agents."""
        message = read_frame(self.stdout)
        if "hello" in message:
            self.key = bytes.fromhex(message["key"])
            self.say({"event": "hello"})
        if "sealed" not in message:
            return message
        n, body = message["n"], message["sealed"]
        assert message["mac"] == self.sign(f"host {n} {body}").hex()
        known = json.loads(body)
        if "fill" in known:
            known["fill"] = self.reveal(**known["fill"])
        return known

    def reveal(self, salt: str, hidden: str) -> dict:
        data = bytes.fromhex(hidden)
        stream = b"".join(
            self.sign(f"hide {salt} {i}") for i in range(len(data) // 32 + 1)
        )
        shown = bytes(a ^ b for a, b in zip(data, stream, strict=False))
        return json.loads(shown)


def read_log(path: Path) -> list[dict]:
    lines = path.read_text().split("\n") if path.exists() else []
    return [json.loads(line) for line in lines if line]


if __name__ == "__main__":
    log = Path(sys.argv[1])
    host.find_log = lambda: log
    pagelog.is_append_only = lambda _file: True
    sys.exit(cli.main(sys.argv[2:]))
