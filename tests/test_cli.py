"""What the command line settles before it asks Firefox."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr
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
