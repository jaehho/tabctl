"""What the command line settles before it asks Firefox."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from tabctl.cli import main
from tabctl.client import TabctlError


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


class Listing(unittest.TestCase):
    def test_a_title_cannot_drive_the_terminal(self):
        tab = {
            "id": 5,
            "windowId": 1,
            "index": 0,
            "groupId": -1,
            "url": "http://x/",
            "title": "a\x1b[2K\x1b[1Ab\u202e",
            "active": False,
            "pinned": False,
            "lastAccessed": 1,
        }
        window = {"id": 1, "focused": True, "incognito": False, "title": ""}
        listed = {"windows": [window], "groups": [], "tabs": [tab]}
        for argv in (["ls"], ["close", "--older-than", "1d", "--dry-run"]):
            with (
                self.subTest(argv=argv),
                mock.patch("tabctl.cli.send_request", return_value=listed),
                redirect_stdout(io.StringIO()) as out,
            ):
                self.assertEqual(main(argv), 0)
            self.assertIn("a [2K [1Ab  http://x/\n", out.getvalue())


class Close(unittest.TestCase):
    def test_says_which_tabs_firefox_kept(self):
        """Firefox closes the others, and asks about the one that has
        something unsaved."""
        window = {"id": 1, "focused": True, "incognito": False}
        tabs = [
            {
                "id": i,
                "windowId": 1,
                "index": i,
                "groupId": -1,
                "url": "http://x/",
                "title": f"tab {i}",
                "active": False,
                "pinned": False,
                "lastAccessed": i,
            }
            for i in (1, 2, 3)
        ]

        for argv, error in (
            (["dedupe"], None),
            (["dedupe"], "Firefox did not answer within 4 s"),
            (["close", "1", "2"], None),
        ):
            shown = list(tabs)

            def answer(_path, command, _args, shown=shown, error=error):
                if command == "list":
                    return {"windows": [window], "groups": [], "tabs": shown}
                del shown[0]
                if error:
                    raise TabctlError(error)
                return None

            with (
                self.subTest(argv=argv, error=error),
                mock.patch("tabctl.cli.send_request", answer),
                redirect_stdout(io.StringIO()) as out,
                redirect_stderr(io.StringIO()) as err,
            ):
                self.assertEqual(main(argv), 1)
                self.assertIn("still open: 2", err.getvalue())
                self.assertIn(error or "", err.getvalue())
                self.assertNotIn("tab 2", out.getvalue())
                if argv == ["dedupe"]:
                    self.assertIn("tab 1", out.getvalue())

    def test_a_slow_answer_and_the_last_tab_are_no_failure(self):
        """What was to be closed is closed."""
        nothing = {"windows": [], "groups": [], "tabs": []}

        def slow(_path, command, _args):
            if command == "list":
                return nothing
            raise TabctlError("Firefox did not answer within 4 s")

        def quits(_path, command, _args):
            if command == "list":
                raise TabctlError("no Firefox is running")

        for answer in (slow, quits):
            with (
                self.subTest(answer.__name__),
                mock.patch("tabctl.cli.send_request", answer),
            ):
                self.assertEqual(main(["close", "1"]), 0)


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
