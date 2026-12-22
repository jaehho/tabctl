"""The record of what agents did, on scratch files."""

import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from tabctl.pagelog import (
    KEEP_DAYS,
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
        self.folder = Path(scratch.name) / "log"

    def names(self, since, until):
        found = read_entries(self.folder, since, until)
        return [entry["n"] for entry in found]

    def test_gives_back_a_range_of_time(self):
        for n, ago in enumerate((30, 26, 2, 0)):
            write_entry(self.folder, {"n": n}, NOW - timedelta(hours=ago))
        self.assertEqual(
            self.names(NOW - timedelta(days=9), NOW), [0, 1, 2, 3]
        )
        day = timedelta(hours=26)
        self.assertEqual(self.names(NOW - day, NOW), [1, 2, 3])
        self.assertEqual(self.names(NOW - day, NOW - day), [1])

    def test_a_broken_line_hides_no_other(self):
        write_entry(self.folder, {"n": 1}, NOW)
        (path,) = self.folder.iterdir()
        with path.open("a") as file:
            file.write('{"time": "2026-\\n[]\\n')
        write_entry(self.folder, {"n": 2}, NOW)
        self.assertEqual(self.names(NOW, NOW), [1, 2])

    def test_a_new_day_deletes_what_is_too_old_and_nothing_else(self):
        for days in (KEEP_DAYS + 1, KEEP_DAYS):
            write_entry(self.folder, {"n": days}, NOW - timedelta(days=days))
        mine = self.folder / "notes.txt"
        mine.write_text("mine")
        write_entry(self.folder, {"n": 0}, NOW)
        long_ago = NOW - timedelta(days=99)
        self.assertEqual(self.names(long_ago, NOW), [KEEP_DAYS, 0])
        self.assertTrue(mine.exists())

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
