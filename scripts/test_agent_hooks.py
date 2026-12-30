import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class HookSetup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="ronin's test ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.codex = self.home / ".codex/hooks.json"
        self.helper = self.home / ".local/bin/agent-status"

    def setup_hooks(self, tool=""):
        return json.loads(subprocess.check_output(
            [sys.executable, "-I", Path(__file__).with_name("install-agent-hooks.py"), tool],
            env={"HOME": str(self.home), "PATH": os.environ["PATH"]},
        ))

    def test_checks_without_writing_and_keeps_foreign_hooks(self):
        self.assertEqual(set(self.setup_hooks().values()), {"missing"})
        self.assertEqual(list(self.home.iterdir()), [])
        for tool, path, original in [
            ("codex", self.codex, {"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "other"}]}]}}),
            ("claude", self.home / ".claude/settings.json", {"enabledPlugins": {"example": True}}),
            ("agy", self.home / ".gemini/config/hooks.json", {"orrery": {"Stop": [{"type": "command", "command": "other"}]}}),
        ]:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(original))
            self.assertEqual(self.setup_hooks(tool)[tool], "installed")
            installed = json.loads(path.read_text())
            if tool == "codex":
                self.assertEqual(installed["hooks"]["Stop"][:1], original["hooks"]["Stop"])
            else:
                for key, value in original.items():
                    self.assertEqual(installed[key], value)
            self.assertEqual(self.setup_hooks(tool)[tool], "installed")
            self.assertEqual(json.loads(path.read_text()), installed)
            backups = list(path.parent.glob(path.name + ".before-ronin-*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(json.loads(backups[0].read_text()), original)

    def test_malformed_input_and_unknown_helper_are_untouched(self):
        self.codex.parent.mkdir()
        for data in ("{", "null", '{"hooks":{"Stop":{}}}'):
            self.codex.write_text(data)
            self.assertNotEqual(self.setup_hooks("codex")["codex"], "installed")
            self.assertEqual(self.codex.read_text(), data)
            self.assertFalse(self.helper.exists())
        self.codex.unlink()
        self.helper.parent.mkdir(parents=True)
        self.helper.write_text("some other utility")
        self.assertIn("Unrecognized", self.setup_hooks("codex")["codex"])
        self.assertFalse(self.codex.exists())
        self.assertEqual(self.helper.read_text(), "some other utility")

    def test_repair_preserves_existing_handlers(self):
        self.setup_hooks("codex")
        full = json.loads(self.codex.read_text())
        broken = json.loads(self.codex.read_text())
        del broken["hooks"]["Stop"]
        self.codex.write_text(json.dumps(broken))
        self.assertEqual(self.setup_hooks()["codex"], "repair")
        self.setup_hooks("codex")
        self.assertEqual(json.loads(self.codex.read_text()), full)


if __name__ == "__main__":
    unittest.main()
