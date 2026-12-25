"""`scripts/release --finish` with a stand-in for `gh`: a second run has
to leave alone what is published."""

import importlib.machinery
import importlib.util
import json
import subprocess
import unittest
from pathlib import Path
from unittest import mock

PATH = str(Path(__file__).resolve().parent.parent / "scripts" / "release")
XPI = Path("dist/tabctl-0.9.0.xpi")


def load_script():
    loader = importlib.machinery.SourceFileLoader("release_script", PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    with mock.patch("sys.dont_write_bytecode", new=True):
        loader.exec_module(module)
    return module


class Finish(unittest.TestCase):
    def finish(self, viewed: subprocess.CompletedProcess) -> list[str]:
        """What --finish has gh and git do, by their verbs."""
        script = load_script()
        done = []

        def run(command, **_):
            verb = " ".join(command[1:3])
            if verb == "release view":
                return viewed
            done.append(verb)
            return subprocess.CompletedProcess(command, 0, "", "")

        with (
            mock.patch.object(script.subprocess, "run", run),
            mock.patch.object(script, "git", lambda *a: done.append(a[0])),
        ):
            script.finish("v0.9.0", XPI)
        return done

    def view(self, *, is_draft: bool, files: tuple[str, ...]):
        found = {"isDraft": is_draft, "assets": [{"name": n} for n in files]}
        return subprocess.CompletedProcess([], 0, json.dumps(found), "")

    def test_publishes_what_is_missing(self):
        missing = subprocess.CompletedProcess([], 1, "", "release not found")
        self.assertEqual(self.finish(missing), ["push", "release create"])
        draft = self.view(is_draft=True, files=())
        self.assertEqual(
            self.finish(draft), ["release delete", "push", "release create"]
        )

    def test_leaves_a_published_release(self):
        whole = self.view(is_draft=False, files=(XPI.name,))
        self.assertEqual(self.finish(whole), [])
        offline = subprocess.CompletedProcess([], 1, "", "error connecting")
        for unsure in (offline, self.view(is_draft=False, files=())):
            with self.assertRaisesRegex(Exception, "v0.9.0"):
                self.finish(unsure)


if __name__ == "__main__":
    unittest.main()
