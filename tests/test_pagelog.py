"""The record of what agents did, on scratch files."""

import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest import mock

from tabctl.pagelog import (
    LogError,
    describe_caller,
    parse_time,
    read_entries,
    write_entry,
)

NOW = datetime(2026, 12, 22, 14, 30, 5, tzinfo=UTC)


class PageLog(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = Path(scratch.name) / "log"
        self.path.touch()
        # Only root can make a file append-only.
        sealed = mock.patch("tabctl.pagelog.is_append_only", lambda _: True)
        sealed.start()
        self.addCleanup(mock.patch.stopall)

    def names(self, since, until):
        found = read_entries(self.path, since, until)
        return [entry and entry["n"] for entry in found]

    def test_gives_back_a_range_of_time(self):
        for n, ago in enumerate((30, 26, 2, 0)):
            write_entry(self.path, {"n": n}, NOW - timedelta(hours=ago))
        self.assertEqual(
            self.names(NOW - timedelta(days=9), NOW), [0, 1, 2, 3]
        )
        day = timedelta(hours=26)
        self.assertEqual(self.names(NOW - day, NOW), [1, 2, 3])
        self.assertEqual(self.names(NOW - day, NOW - day), [1])

    def test_what_another_program_adds_hides_no_entry(self):
        write_entry(self.path, {"n": 1}, NOW)
        with self.path.open("a") as file:
            file.write('[]\n{"time": "2026-\n{"n": 7, "x')
        write_entry(self.path, {"n": 2, "x": "a\nb\u2028c"}, NOW)
        self.assertEqual(self.names(NOW, NOW), [1, None, None, None, 2])

    def test_an_entry_is_on_disk_or_an_error(self):
        full = Path("/dev/full")
        for path in (self.path.with_name("none"), self.path.parent, full):
            with self.subTest(path=path), self.assertRaises(LogError):
                write_entry(path, {"n": 1}, NOW)

    def test_a_file_that_could_be_changed_is_not_taken(self):
        mock.patch.stopall()
        with self.assertRaisesRegex(LogError, "not append-only"):
            write_entry(self.path, {"n": 1}, NOW)
        self.assertEqual(self.path.read_text(), "")

    def test_times_as_people_write_them(self):
        for text, time in (
            ("90m", NOW - timedelta(minutes=90)),
            ("9:05", NOW.replace(hour=9, minute=5, second=0)),
            ("2026-12-21T10:00+00:00", datetime(2026, 12, 21, 10, tzinfo=UTC)),
        ):
            with self.subTest(text=text):
                self.assertEqual(parse_time(text, NOW), time)
        for text in ("", "soon", "25:00", "5x"):
            with (
                self.subTest(text=text),
                self.assertRaisesRegex(ValueError, "not a time"),
            ):
                parse_time(text, NOW)

    def test_a_caller_cannot_fill_the_log_or_pass_for_another_process(self):
        told = {"session": "s" * 999, "folder": 5, "pid": 1, "result": "x"}
        caller = describe_caller(told, 77)
        self.assertEqual(caller, {"session": "s" * 200, "pid": 77})
        self.assertEqual(describe_caller("x", 77), {"pid": 77})


if __name__ == "__main__":
    unittest.main()
