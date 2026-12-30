"""Run the extracted release as an installed mod without any personal configuration."""
from __future__ import annotations

from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import package_plugin


class PackageTests(unittest.TestCase):
    def test_standalone_release_and_private_file_exclusions(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp = Path(tmp).resolve()
            source = temp / "source"
            mod = source / "mods/swarm"
            mod.mkdir(parents=True)
            for name in package_plugin.MOD_FILES:
                shutil.copyfile(ROOT / "mods/swarm" / name, mod / name)
            (source / "skills/herdr-swarm").mkdir(parents=True)
            for path in ("LICENSE", "skills/herdr-swarm/SKILL.md"):
                shutil.copyfile(ROOT / path, source / path)
            for name in ("hub.json", "config.toml", "swarm.sqlite3", ".env", "client.log", "extra.py"):
                (mod / name).write_text("synthetic-private-marker", encoding="utf-8")
            blob = package_plugin.build(source)
            self.assertEqual(blob, package_plugin.build(ROOT))
            app = temp / "app"
            with zipfile.ZipFile(BytesIO(blob)) as archive:
                self.assertIsNone(archive.testzip())
                self.assertEqual(set(archive.namelist()),
                                 {"swarm/" + n for n in (*package_plugin.MOD_FILES, "SKILL.md", "LICENSE")})
                archive.extractall(app / "mods")
            plugin = app / "mods/swarm"
            env = dict(os.environ, HERDR_APP_HOME=str(app), HERDR_SWARM_HOME=str(temp / "state"))
            env.pop("HC_TERMINAL_ID", None)
            for folder in ("project alpha", "样例乙"):
                cwd = temp / folder
                cwd.mkdir()
                (cwd / "config.toml").write_text("not a Swarm registry", encoding="utf-8")
                for cmd in ("workspaces", "snapshot"):
                    result = subprocess.run([sys.executable, "-B", "-X", "utf8", str(plugin / "swarm.py"), cmd],
                                            cwd=cwd, env=env, capture_output=True, check=True)
                    data = json.loads(result.stdout)["data"]
                    self.assertEqual(data["workspaces"], [{"id": "current", "access": "current"}])
                    self.assertNotIn(folder, json.dumps(data, ensure_ascii=False))
                self.assertEqual([p.name for p in cwd.iterdir()], ["config.toml"])
            self.assertFalse((temp / "state").exists())
            (mod / "main.js").write_text("// synthetic@" + "sample.invalid", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "main.js"):
                package_plugin.build(source)
