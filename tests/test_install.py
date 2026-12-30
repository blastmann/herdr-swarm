from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
INSTALLER = PROJECT / "scripts/install.py"


class InstallerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve() / "test home"
        self.home.mkdir()
        (self.home / "config.toml").write_text("version = 1\n", encoding="utf-8")
        self.app_home = self.home / ".config/herdr-app"
        (self.app_home / "layouts").mkdir(parents=True)
        (self.app_home / "mods/tabs-timers").mkdir(parents=True)

        # Synthetic personal cloned layout + tabs-timers mod + keys.json
        (self.app_home / "layouts/main-timers.json").write_text(
            json.dumps({
                "id": "root",
                "cloned_from": {"name": "main", "version": "0.1.12"},
                "children": [{
                    "id": "panel",
                    "children": [{
                        "id": "panel-body",
                        "type": "stack",
                        "children": [
                            {"id": "files", "type": "block", "content": {"mod": "files"}},
                            {"id": "context-bridge", "type": "block", "content": {"mod": "context-bridge"}},
                        ],
                    }],
                }],
            }),
            encoding="utf-8",
        )
        (self.app_home / "mods/tabs-timers/main.js").write_text(
            'const basePanels = shared("workspace.panels") ?? ["files", "changes"];\n'
            '    const enabled = basePanels.includes("context-bridge") ? basePanels : [...basePanels, "context-bridge"];\n'
            '      .when(enabled.includes("context-bridge"), el => el.child(panelButton("context-bridge", "Bridge", "mods/context-bridge/bridge.svg")))\n',
            encoding="utf-8",
        )
        (self.app_home / "keys.json").write_text(
            json.dumps({"global": {"cmd-alt-b": "tabs-timers.bridge"}}),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_installer(self, *args: str) -> subprocess.CompletedProcess[str]:
        env = {k:v for k,v in os.environ.items() if k not in ("HERDR_APP_HOME","HERDR_SWARM_HOME")}
        return subprocess.run(
            [sys.executable, str(INSTALLER), "--hub",str(self.home),"--home", str(self.home), *args],
            capture_output=True, env=env,
            encoding="utf-8",
        )

    def test_installed_cli_uses_pinned_hub_interpreter_and_data_from_any_cwd(self):
        app = self.home / "界面 'Test'"
        (self.home / "config.toml").write_text(
            "version=1\n[workspaces.example]\npath='.'\naccess='read'\n", encoding="utf-8")
        applied = self.run_installer("--apply", "--app-home", str(app))
        self.assertEqual(applied.returncode, 0, msg=applied.stderr)
        mod = app / "mods/swarm"
        pin = json.loads((mod / "hub.json").read_text(encoding="utf-8"))
        self.assertEqual(Path(pin["hub"]), self.home)
        self.assertEqual(pin["python"], sys.executable)
        self.assertEqual(Path(pin["state_dir"]), self.home / ".config/herdr-swarm")
        # A terminal may have different environment variables from the desktop process.
        other = self.home / "unrelated"
        other.mkdir()
        (other / "config.toml").write_text("invalid file", encoding="utf-8")
        (other / "swarm.sqlite3").write_bytes(b"should never open this")
        result = subprocess.run(
            [pin["python"], "-B", "-X", "utf8", str(mod / "swarm.py"), "snapshot"],
            cwd=other, env=dict(os.environ, HERDR_SWARM_HOME=str(other)),
            capture_output=True, encoding="utf-8", check=True)
        data = json.loads(result.stdout)["data"]
        self.assertEqual(data["workspaces"], [{"id":"example","access":"read"}])
        self.assertEqual(data["swarms"], [])
        self.assertFalse(Path(pin["state_dir"]).exists())
        self.assertNotIn(str(self.home), result.stdout)

    def test_invalid_registry_does_not_install_anything(self):
        (self.home / "config.toml").write_text("version=22",encoding="utf-8")
        bad = self.run_installer("--apply")
        self.assertNotEqual(bad.returncode,0)
        self.assertIn("不支持的工作区配置版本",bad.stderr)
        self.assertFalse((self.app_home / "mods/swarm").exists())

    def install_default(self, *args):
        return subprocess.run(
            [sys.executable, str(INSTALLER), "--home", str(self.home), *args],
            cwd=self.home, capture_output=True, encoding="utf-8",
        )

    def test_install_without_controller_or_registry(self):
        (self.home / "config.toml").write_text("unrelated config", encoding="utf-8")
        self.assertEqual(self.install_default("--dry-run").returncode, 0)
        self.assertFalse((self.app_home / "mods/swarm").exists())
        result = self.install_default("--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        mod = self.app_home / "mods/swarm"
        binding = json.loads((mod / "hub.json").read_text(encoding="utf-8"))
        self.assertNotIn("hub", binding)
        self.assertTrue((mod / "SKILL.md").is_file())
        self.assertFalse((self.home / ".agents").exists())
        self.assertEqual(binding["mode"], "current")
        self.assertEqual(self.install_default("--apply").returncode, 0)
        snap = subprocess.run([sys.executable, "-B", str(mod / "swarm.py"), "snapshot"],
                              cwd=self.home, env={k:v for k,v in os.environ.items() if k!="HC_TERMINAL_ID"},
                              capture_output=True, check=True)
        self.assertEqual(json.loads(snap.stdout)["data"]["workspaces"][0]["id"], "current")

    def test_managed_upgrade_remains_managed(self):
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        pin = self.app_home / "mods/swarm/hub.json"
        old = pin.read_bytes()
        self.assertEqual(self.install_default("--apply", "--replace").returncode, 0)
        self.assertEqual(pin.read_bytes(), old)
        (self.home / "config.toml").write_text("invalid", encoding="utf-8")
        self.assertNotEqual(self.install_default("--apply", "--replace").returncode, 0)
        self.assertEqual(pin.read_bytes(), old)

    def test_dry_run_apply_idempotence_replace_backup_and_symlink_refusal(self) -> None:
        dry = self.run_installer("--dry-run")
        self.assertEqual(dry.returncode, 0, msg=dry.stderr)
        self.assertFalse((self.app_home / "mods/swarm/main.js").exists())

        applied = self.run_installer("--apply")
        self.assertEqual(applied.returncode, 0, msg=applied.stderr)
        self.assertTrue((self.app_home / "mods/swarm/main.js").is_file())
        self.assertTrue((self.app_home / "mods/swarm/codex_session.py").is_file())
        for icon in ("bee-queen.svg", "avatar-queen.svg", "avatar-worker-blue.svg", "play.svg", "search.svg", "check.svg"):
            self.assertTrue((self.app_home / "mods/swarm" / icon).is_file(), f"missing installed asset {icon}")
        self.assertTrue((self.home / ".agents/skills/herdr-swarm/SKILL.md").is_file())
        for extra in (".gemini", ".pi", ".claude"):
            self.assertFalse((self.home / extra).exists())
        self.assertTrue((self.app_home / "mods/swarm/hub.json").is_file())
        self.assertNotIn("swarm", (self.app_home / "layouts/main-timers.json").read_text())
        self.assertNotIn("swarm", (self.app_home / "mods/tabs-timers/main.js").read_text())

        # Re-running is idempotent (0 changes needed)
        again = self.run_installer("--apply")
        self.assertEqual(again.returncode, 0)
        self.assertIn("Already up to date", again.stdout)

        # Modified file refuses without --replace, and backs up (0600) with --replace
        target_js = self.app_home / "mods/swarm/main.js"
        target_js.write_text("// local edit\n", encoding="utf-8")
        refused = self.run_installer("--apply")
        self.assertNotEqual(refused.returncode, 0)

        replaced = self.run_installer("--apply", "--replace")
        self.assertEqual(replaced.returncode, 0, msg=replaced.stderr)
        swarm_backups = list((self.home / ".config/herdr-swarm/backups").rglob("mods/swarm/main.js"))
        ui_backups = list((self.home / ".config/herdr-swarm/backups").rglob("ui-integration/personal-tabs-mod/main.js"))
        self.assertEqual(len(swarm_backups), 1)
        self.assertEqual(len(ui_backups), 0)
        if os.name != "nt":
            self.assertEqual(os.stat(swarm_backups[0]).st_mode & 0o777, 0o600)

        # Symlink target is strictly refused
        target_js.unlink()
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(self.home / ".agents"),str(target_js))
        else:
            os.symlink(self.home / "missing", target_js)
        sym_refused = self.run_installer("--apply", "--replace")
        self.assertNotEqual(sym_refused.returncode, 0)
        self.assertIn("symbolic link", sym_refused.stderr)


if __name__ == "__main__":
    unittest.main()
