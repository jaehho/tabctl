"""What breaks silently between the extension's files."""

import json
import re
import unittest
from collections import Counter
from pathlib import Path

EXTENSION = Path(__file__).resolve().parent.parent / "extension"


class SharedScope(unittest.TestCase):
    def test_no_function_is_declared_twice(self):
        """The background's scripts share one scope, where the later of
        two functions with one name takes the place of the first."""
        manifest = json.loads((EXTENSION / "manifest.json").read_text())
        names = Counter(
            name
            for script in manifest["background"]["scripts"]
            for name in re.findall(
                r"^(?:async )?function (\w+)",
                (EXTENSION / script).read_text(),
                re.MULTILINE,
            )
        )
        self.assertGreater(len(names), 10)
        self.assertEqual([n for n, count in names.items() if count > 1], [])


if __name__ == "__main__":
    unittest.main()
