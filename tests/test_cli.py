"""What the command line settles before it asks Firefox."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from tabctl.cli import main


class Goto(unittest.TestCase):
    def test_refuses_a_url_without_a_fragment(self):
        """Exit 2 is argparse's: with no host in the scratch runtime
        dir, a request that got as far as the socket would exit 1."""
        for url in ("http://127.0.0.1:2718/?file=a.py", "http://x/#", "x/# "):
            with (
                self.subTest(url=url),
                tempfile.TemporaryDirectory() as runtime,
                mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": runtime}),
                redirect_stderr(io.StringIO()) as err,
                self.assertRaises(SystemExit) as exited,
            ):
                main(["goto", url])
            self.assertEqual(exited.exception.code, 2)
            self.assertIn("no #fragment", err.getvalue())


class WindowPerOrigin(unittest.TestCase):
    def test_says_when_the_extension_ignored_it(self):
        """An extension before --window-per-origin answers without
        titlePreface and has put the tab in the window focused last."""
        tab = {"id": 5, "windowId": 1}
        for result, warned in (
            ({"tab": tab, "created": True}, True),
            ({"tab": tab, "created": True, "titlePreface": "h — "}, False),
        ):
            with (
                self.subTest(result=result),
                mock.patch("tabctl.cli.send_request", return_value=result),
                redirect_stderr(io.StringIO()) as err,
                redirect_stdout(io.StringIO()),
            ):
                code = main(["open", "http://x/", "--window-per-origin"])
            self.assertEqual(code, 0)
            self.assertEqual("older than" in err.getvalue(), warned)
