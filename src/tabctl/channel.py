"""Signed messages between the host and the extension.

They talk through pipes, and any program of the same user can open
Firefox's ends of these through /proc/PID/fd. Such a program could pass
for the host, to act without a line in the record or to say that one was
written, or pass for the extension, to ask for logins. So the host's
first message carries a key that is new for each host, and from then on
whatever concerns agents is signed with it and numbered: a message that
is forged, repeated or out of order is not heeded. Passwords are hidden
too, since a program could take a message out of the pipe.

This does not hold against a program that takes the first message as the
host starts. A new host finds agents switched off.
"""

import hashlib
import hmac
import json
import secrets

KEY_BYTES = 32
BLOCK_BYTES = hashlib.sha256().digest_size


class Channel:
    def __init__(self) -> None:
        self._key = secrets.token_bytes(KEY_BYTES)
        self._sent = 0
        self._received = 0

    @property
    def key(self) -> str:
        """For the first message, and for nothing else."""
        return self._key.hex()

    def _sign(self, text: str) -> bytes:
        return hmac.digest(self._key, text.encode(), "sha256")

    def seal(self, message: dict) -> dict:
        """message as the extension takes it from this host only."""
        self._sent += 1
        body = json.dumps(message)
        mac = self._sign(f"host {self._sent} {body}").hex()
        return {"n": self._sent, "sealed": body, "mac": mac}

    def unseal(self, envelope: dict) -> dict | None:
        """The message in an envelope from the extension; None if it is
        not the extension's or not a new one."""
        n, body = envelope.get("n"), envelope.get("sealed")
        mac = envelope.get("mac")
        if not (
            type(n) is int and isinstance(body, str) and isinstance(mac, str)
        ):
            return None
        expected = self._sign(f"extension {n} {body}").hex()
        if n <= self._received or not hmac.compare_digest(
            expected.encode(), mac.encode()
        ):
            return None
        self._received = n
        return json.loads(body)

    def hide(self, message: dict) -> dict:
        """message, unreadable without the key: XORed with a stream of
        HMACs over a counter and a salt that is used once."""
        data = json.dumps(message).encode()
        salt = secrets.token_hex(16)
        stream = b"".join(
            self._sign(f"hide {salt} {i}")
            for i in range(len(data) // BLOCK_BYTES + 1)
        )
        hidden = bytes(a ^ b for a, b in zip(data, stream, strict=False))
        return {"salt": salt, "hidden": hidden.hex()}
