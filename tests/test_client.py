"""What the command line says when the host gives no answer."""

import socket
import tempfile
import threading
import unittest
from pathlib import Path

from tabctl.client import TabctlError, send_request


class NoAnswer(unittest.TestCase):
    def test_says_what_may_have_been_done(self):
        """The skill has an agent look before it repeats such a step."""
        for command, warned in (
            ("page-act", True),
            ("page-login", True),
            ("page-go", True),
            ("page-read", False),
            ("list", False),
        ):
            with (
                self.subTest(command=command),
                tempfile.TemporaryDirectory() as folder,
                socket.socket(socket.AF_UNIX) as host,
            ):
                path = Path(folder) / "host.sock"
                host.bind(str(path))
                host.listen()
                hangs_up = threading.Thread(target=hang_up, args=(host,))
                hangs_up.start()
                with self.assertRaises(TabctlError) as raised:
                    send_request(path, command, {})
                hangs_up.join()
                said = "may have been done" in str(raised.exception)
                self.assertEqual(said, warned)

    def test_nothing_was_done_without_a_host(self):
        with self.assertRaises(TabctlError) as raised:
            send_request(Path("/nonexistent/host.sock"), "page-act", {})
        self.assertNotIn("may have been done", str(raised.exception))


def hang_up(host: socket.socket) -> None:
    """Take one request and close the connection."""
    connection, _ = host.accept()
    with connection:
        connection.makefile("rb").readline()
