"""Portable launch and path invariants. These tests never invoke an AI service."""
from pathlib import Path
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1] / "mods/swarm"
sys.path.insert(0, str(MOD))
import dispatcher
import registry
import terminals


class PortableRuntimeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="swarm test ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "演示 项目"
        self.project.mkdir()

    def test_paths_from_hub_and_home(self):
        hub = self.root / "controller"
        hub.mkdir()
        (hub / "config.toml").write_text(
            "version=1\n[workspaces.local]\npath='../演示 项目'\naccess='read'\n"
            "[workspaces.home]\npath='~/演示 项目'\naccess='read'\n", encoding="utf-8")
        with patch.dict(os.environ, {"HOME":str(self.root), "USERPROFILE":str(self.root)}):
            reg = registry.Registry(hub)
            for alias in ("local", "home"):
                self.assertTrue(registry.same_location(reg.resolve(alias,"research").root, self.project))
        self.assertFalse(registry.same_location(self.root,self.project))
        for invalid in (r"\\example.invalid\share", "//example.invalid/share", "C:relative"):
            reg.projects["local"]["path"] = invalid
            self.assertRaises(registry.Refused,reg.resolve,"local","research")

    @unittest.skipIf(os.name == "nt", "POSIX aliases")
    def test_macos_normalizes_only_verified_system_aliases(self):
        with patch.object(sys, "platform","darwin"), patch.object(Path,"is_symlink",return_value=True):
            with patch.object(os,"readlink",return_value="private/var"):
                self.assertEqual(registry._system_path(Path("/var/folders/test")),Path("/private/var/folders/test"))
            with patch.object(os,"readlink",return_value="/private/tmp"):
                self.assertEqual(registry._system_path(Path("/tmp/demo")),Path("/private/tmp/demo"))
            with patch.object(os,"readlink",return_value="/unexpected"):
                self.assertEqual(registry._system_path(Path("/tmp/demo")),Path("/tmp/demo"))
        link = self.root / "redirect"
        link.symlink_to(self.project, target_is_directory=True)
        self.assertRaises(registry.Refused,registry.local_path,link / "child")

    def test_posix_and_powershell_quote_paths_as_single_arguments(self):
        exe = "/tmp/It's a test/bin/python3"
        script = "/tmp/test;$HOME && $(x)/工具.py"
        posix = dispatcher.launcher_command(exe, script, False)
        self.assertEqual(shlex.split(posix),[exe, "-X", "utf8", "-B", script])
        win = dispatcher.launcher_command("C:/Program Files/python.exe","D:/It's ours/$demo.py",True)
        self.assertEqual(win, "& 'C:/Program Files/python.exe' -X utf8 -B 'D:/It''s ours/$demo.py'")

    def test_dispatcher_uses_current_python_interpreter(self):
        with patch.object(terminals,"launch") as start:
            terminals.start_dispatcher({}, "sw-12345678",self.root)
            self.assertEqual(start.call_args.args[-1],
                             [sys.executable,"-X","utf8","-B",str(terminals.SCRIPT),"daemon","--swarm","sw-12345678"])

    def test_lock_is_exclusive_across_processes_and_released_after_close(self):
        lock = self.root / "worker.lock"
        script = """
import sys
from pathlib import Path
from terminals import exclusive, Refused
try:
    with exclusive(Path(sys.argv[1])):
        print('acquired')
except Refused as exc:
    print(exc.code)
"""
        def probe():
            return subprocess.check_output([sys.executable,"-X","utf8","-B","-c",script,str(lock)],
                                           cwd=MOD, text=True, timeout=15).strip()
        with terminals.exclusive(lock):
            self.assertEqual(probe(), "busy")
        self.assertEqual(probe(), "acquired")


if __name__ == "__main__":
    unittest.main()
