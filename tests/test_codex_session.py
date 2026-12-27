"""Isolated Codex session launcher, path safety, and offline CLI simulation tests."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

PROJECT = Path(__file__).resolve().parents[1]
MOD = PROJECT / "mods/swarm"
sys.path.insert(0, str(MOD))

import board
import codex_session
import members
import registry
from registry import Refused
import swarm
import terminals

FAKE_CODEX = r"""
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
codex_home = os.environ.get("CODEX_HOME", "")
sqlite_home = os.environ.get("CODEX_SQLITE_HOME", "")
auth_file = Path(codex_home) / "auth.json" if codex_home else None

if args[:2] == ["login", "status"]:
    if auth_file and auth_file.is_file():
        print("Logged in")
        raise SystemExit(0)
    print("Not logged in", file=sys.stderr)
    raise SystemExit(1)

if args[:1] == ["login"]:
    assert codex_home and codex_home == sqlite_home
    token = sys.stdin.read().strip() or "interactive-ok"
    Path(codex_home).mkdir(parents=True, exist_ok=True)
    auth_file.write_text(json.dumps({"token": token, "args": args[1:]}), encoding="utf-8")
    print("LOGIN_OK:" + token)
    raise SystemExit(0)

if "--require-auth" in args and not (auth_file and auth_file.is_file()):
    print("AUTH_REQUIRED", file=sys.stderr)
    raise SystemExit(42)

stdin_text = sys.stdin.read() if "--read-stdin" in args else ""
if codex_home:
    Path(codex_home).mkdir(parents=True, exist_ok=True)
    (Path(codex_home) / "history.jsonl").write_text("isolated-history\n", encoding="utf-8")
if "--emit-osc" in args:
    sys.stdout.write("\x1b]9;herdr-osc-ok\x07")
    sys.stdout.flush()

payload = {
    "argv": args,
    "codex_home": codex_home,
    "sqlite_home": sqlite_home,
    "stdin": stdin_text,
}
print(json.dumps(payload, ensure_ascii=False))
if "--exit-code" in args:
    idx = args.index("--exit-code")
    raise SystemExit(int(args[idx + 1]))
"""


class CodexSessionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="swarm codex ")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.fake_home = self.root / "fake user"
        self.fake_home.mkdir()
        self.default_codex = self.fake_home / ".codex"
        self.default_codex.mkdir()
        (self.default_codex / "auth.json").write_text('{"account":"primary-do-not-touch"}', encoding="utf-8")
        (self.default_codex / "history.jsonl").write_text("primary-history\n", encoding="utf-8")

        self.hub = self.root / "hub"
        self.hub.mkdir()
        self.repo = self.root / "project"
        self.repo.mkdir()
        self.state_dir = self.root / "swarm state"
        self.fake_codex = self.root / "fake_codex.py"
        self.fake_codex.write_text(FAKE_CODEX, encoding="utf-8")

        self.config = self.hub / "config.toml"
        self.write_config()

        clean_env = {
            k: v for k, v in os.environ.items()
            if k not in ("HC_TERMINAL_ID", "HERDR_SWARM_HOME", "HERDR_APP_HOME",
                         "CODEX_HOME", "CODEX_SQLITE_HOME")
        }
        clean_env.update({
            "HOME": str(self.fake_home),
            "USERPROFILE": str(self.fake_home),
            "HERDR_SWARM_HOME": str(self.state_dir),
        })
        p_env = patch.dict(os.environ, clean_env, clear=True)
        self.addCleanup(p_env.stop)
        p_env.start()

        p_inst = patch.object(board, "installation", return_value={})
        self.addCleanup(p_inst.stop)
        p_inst.start()

        p_home = patch.object(Path, "home", return_value=self.fake_home)
        self.addCleanup(p_home.stop)
        p_home.start()

    def write_config(self, swarm_extra: str = "") -> None:
        self.config.write_text(
            "version = 1\n"
            "[swarm]\n"
            "auto_open_board = false\n"
            f"{swarm_extra}\n"
            "[workspaces.demo]\n"
            "path = '../project'\n"
            "access = 'read'\n",
            encoding="utf-8",
        )

    def test_config_default_false_example_true_validation_and_fingerprint_exclusion(self) -> None:
        reg_default = registry.Registry(self.hub)
        self.assertFalse(reg_default.isolate_codex_sessions)
        fp_default = reg_default.resolve("demo", "research").fingerprint

        self.write_config("isolate_codex_sessions = true")
        reg_enabled = registry.Registry(self.hub)
        self.assertTrue(reg_enabled.isolate_codex_sessions)
        self.assertEqual(reg_enabled.resolve("demo", "research").fingerprint, fp_default)

        self.write_config("isolate_codex_sessions = 'true'")
        self.assertRaises(Refused, registry.Registry, self.hub)

        self.write_config("isolate_codex_sessions = 1")
        self.assertRaises(Refused, registry.Registry, self.hub)

        # config.example.toml defaults to true and parses cleanly.
        example_hub = self.root / "example-hub"
        example_hub.mkdir()
        (example_hub / "config.toml").write_text(
            (PROJECT / "config.example.toml").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        reg_example = registry.Registry(example_hub)
        self.assertTrue(reg_example.isolate_codex_sessions)

    def test_member_program_root_program_and_non_codex_agents(self) -> None:
        self.write_config("cli_permissions = 'full'\nisolate_codex_sessions = false\nallowed_agents = ['codex', 'agy', 'pi']")
        reg_off = registry.Registry(self.hub)

        with patch.object(terminals, "program", side_effect=lambda agent, perms="inherit": (
            ["codex-bin", "--no-daemon", *terminals.permission_flags(agent, perms)]
            if agent == "codex"
            else ["agy-bin", *terminals.permission_flags(agent, perms)]
        )):
            # Off: raw argv preserved for member and root.
            self.assertEqual(
                members.program(reg_off, "sw-12345678", "api", "codex"),
                ["codex-bin", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"],
            )
            self.assertEqual(
                codex_session.root_program(reg_off),
                ["codex-bin", "--no-daemon"],
            )

            # On: only codex wrapped; member keeps full permissions, root keeps inherit.
            self.write_config(
                "cli_permissions = 'full'\n"
                "isolate_codex_sessions = true\n"
                "allowed_agents = ['codex', 'agy', 'pi']\n"
                "[swarm.pi]\n"
                "enabled = true"
            )
            reg_on = registry.Registry(self.hub)

            codex_member = members.program(reg_on, "sw-12345678", "api", "codex")
            self.assertEqual(
                codex_member,
                [
                    sys.executable, "-X", "utf8", "-B", str(codex_session.SCRIPT),
                    "exec", "--",
                    "codex-bin", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox",
                ],
            )

            codex_root = codex_session.root_program(reg_on)
            self.assertEqual(
                codex_root,
                [
                    sys.executable, "-X", "utf8", "-B", str(codex_session.SCRIPT),
                    "exec", "--",
                    "codex-bin", "--no-daemon",
                ],
            )
            self.assertNotIn("--dangerously-bypass-approvals-and-sandbox", codex_root)

            # Non-codex agents are never wrapped.
            self.assertEqual(
                members.program(reg_on, "sw-12345678", "ui", "agy"),
                ["agy-bin", "--dangerously-skip-permissions"],
            )
            with patch.object(members.shutil, "which", return_value="node-bin"):
                pi_argv = members.program(reg_on, "sw-12345678", "ops", "pi")
                self.assertEqual(pi_argv[0], "node-bin")
                self.assertNotIn(str(codex_session.SCRIPT), pi_argv)

    def test_add_and_revive_apply_isolation_toggle_without_revoking_group(self) -> None:
        self.write_config("isolate_codex_sessions = true")
        launched: list[tuple[str, list[str]]] = []
        terms = {
            "t1": {
                "address": "t1", "name": "root", "state": "live", "parent": None,
                "cwd": str(self.hub), "created_ms": 1001, "turn": 0,
                "status": {"app": "codex", "state": "idle"}, "labels": {},
            }
        }

        def fake_hc(cmd, *args):
            if cmd == "ls":
                return {"terminals": [{k: t[k] for k in ("address", "name", "state")} for t in terms.values()]}
            if args[0] not in terms:
                raise Refused("offline")
            return terms[args[0]]

        def fake_launch(parent, sid, member, cwd, argv):
            launched.append((member, list(argv)))
            idx = len(terms) + 1
            addr = f"t{idx}"
            app_name = "antigravity" if argv[0] == "agy-bin" else "codex"
            terms[addr] = {
                "address": addr, "name": f"{sid}-{member}", "state": "live",
                "parent": parent["address"], "cwd": str(cwd), "created_ms": 1000 + idx,
                "turn": 0, "status": {"app": app_name, "state": "idle"},
                "labels": {"hm.swarm": sid, "hm.member": member},
            }
            return terms[addr]

        with (
            patch.dict(os.environ, {"HC_TERMINAL_ID": "t1"}),
            patch.object(registry, "controller_root", return_value=self.hub),
            patch.object(terminals, "hc", side_effect=fake_hc),
            patch.object(terminals, "launch", side_effect=fake_launch),
            patch.object(terminals, "program", side_effect=lambda a, p="inherit": [f"{a}-bin", "--no-daemon"] if a == "codex" else ["agy-bin"]),
        ):
            reg = registry.Registry(self.hub)
            init_res = swarm.command(reg, swarm.parser().parse_args(
                ["init", "--bind-self", "--workspace-id", "demo", "--mode", "research", "--goal", "测试隔离"]
            ))
            sid = init_res["swarm_id"]

            swarm.command(reg, swarm.parser().parse_args(
                ["add", "--swarm", sid, "--name", "c1", "--agent", "codex", "--brief", "首次启动"]
            ))
            swarm.command(reg, swarm.parser().parse_args(
                ["add", "--swarm", sid, "--name", "a1", "--agent", "agy", "--brief", "非 codex"]
            ))

            # Mark c1 exited and revive it; isolation must still wrap codex.
            terms["t3"]["state"] = "exited"
            terms["t3"]["name"] = ""
            swarm.command(reg, swarm.parser().parse_args(["revive", "--swarm", sid, "--name", "c1"]))

            # Toggle switch off; group stays valid and next revive uses raw argv.
            self.write_config("isolate_codex_sessions = false")
            reg_off = registry.Registry(self.hub)
            terms["t5"]["state"] = "exited"
            terms["t5"]["name"] = ""
            swarm.command(reg_off, swarm.parser().parse_args(["revive", "--swarm", sid, "--name", "c1"]))

        codex_launches = [argv for member, argv in launched if member == "c1"]
        agy_launches = [argv for member, argv in launched if member == "a1"]
        self.assertEqual(len(codex_launches), 3)
        self.assertEqual(codex_launches[0][:6], [sys.executable, "-X", "utf8", "-B", str(codex_session.SCRIPT), "exec"])
        self.assertEqual(codex_launches[1][:6], [sys.executable, "-X", "utf8", "-B", str(codex_session.SCRIPT), "exec"])
        self.assertEqual(codex_launches[2], ["codex-bin", "--no-daemon"])
        self.assertEqual(agy_launches, [["agy-bin"]])

    def test_path_safety_rejects_links_junctions_unc_files_and_default_overlap(self) -> None:
        # 1. Default ~/.codex overlap: codex-home == ~/.codex
        with patch.object(codex_session, "data_home", return_value=self.fake_home):
            # data_home()/codex-home is not ~/.codex, should pass
            self.assertEqual(codex_session.codex_home(), self.fake_home / "codex-home")

        # Directly overlapping ~/.codex via nested path
        with patch.object(codex_session, "data_home", return_value=self.default_codex):
            self.assertRaises(Refused, codex_session.codex_home)

        # codex-home equals ~/.codex when DIR_NAME matches
        with patch.object(codex_session, "DIR_NAME", ".codex"), patch.object(codex_session, "data_home", return_value=self.fake_home):
            self.assertRaises(Refused, codex_session.codex_home)

        # Regular file occupying codex-home
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / "codex-home").write_text("not a dir", encoding="utf-8")
        self.assertRaises(Refused, codex_session.codex_home)
        (self.state_dir / "codex-home").unlink()

        # UNC path refused
        with patch.dict(os.environ, {"HERDR_SWARM_HOME": r"\\example.invalid\share"}):
            self.assertRaises(Refused, codex_session.codex_home)

        # Symlink or Windows junction at codex-home refused
        target = self.root / "redirect-target"
        target.mkdir()
        link = self.state_dir / "codex-home"
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(target), str(link))
        else:
            os.symlink(target, link)
        self.assertRaises(Refused, codex_session.codex_home)

    def test_offline_exec_isolates_env_preserves_stdin_osc_args_exit_and_never_falls_back(self) -> None:
        self.write_config("isolate_codex_sessions = true")
        reg = registry.Registry(self.hub)
        brief = "外部派工简报: 'keep quotes' & \"double\" --flag-like 中文"
        with patch.object(terminals, "program", return_value=[sys.executable, "-X", "utf8", "-B", str(self.fake_codex), "--no-daemon"]):
            root_argv = codex_session.root_program(reg)

        full_argv = [*root_argv, "--read-stdin", "--emit-osc", "--exit-code", "7", brief]
        proc = subprocess.run(
            full_argv,
            input="hello interactive stdin\n",
            capture_output=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(proc.returncode, 7)
        self.assertIn("\x1b]9;herdr-osc-ok\x07", proc.stdout)
        json_line = proc.stdout.split("\x07", 1)[1].strip()
        payload = json.loads(json_line)

        expected_home = str(self.state_dir / "codex-home")
        self.assertEqual(payload["codex_home"], expected_home)
        self.assertEqual(payload["sqlite_home"], expected_home)
        self.assertEqual(payload["stdin"], "hello interactive stdin\n")
        self.assertEqual(payload["argv"][0], "--no-daemon")
        self.assertEqual(payload["argv"][-1], brief)

        # Isolated history written privately; primary ~/.codex untouched and never copied.
        self.assertTrue((self.state_dir / "codex-home" / "history.jsonl").is_file())
        self.assertEqual((self.default_codex / "history.jsonl").read_text(encoding="utf-8"), "primary-history\n")
        self.assertEqual((self.default_codex / "auth.json").read_text(encoding="utf-8"), '{"account":"primary-do-not-touch"}')
        self.assertFalse((self.state_dir / "codex-home" / "auth.json").exists())

        # Unauthenticated isolated session fails explicitly and never falls back to default ~/.codex auth.
        auth_proc = subprocess.run(
            [*root_argv, "--require-auth"],
            capture_output=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(auth_proc.returncode, 42)
        self.assertIn("AUTH_REQUIRED", auth_proc.stderr)

    def test_offline_status_and_standalone_login_flow(self) -> None:
        fake_base = [sys.executable, "-X", "utf8", "-B", str(self.fake_codex)]
        with patch.object(codex_session, "_codex_base_argv", return_value=fake_base):
            # Before login: directory does not exist, status is read-only and reports unauthenticated
            # even though default ~/.codex has auth.json.
            info = codex_session.login_status()
            self.assertFalse(info["logged_in"])
            self.assertFalse(info["codex_home_exists"])
            self.assertFalse((self.state_dir / "codex-home").exists())
            self.assertEqual(info["login_argv"], codex_session.login_command())
            self.assertIn("独立登录", info["next_action"])

            # CLI status --json output
            with patch("builtins.print") as mock_print:
                rc = codex_session.main(["status", "--json"])
            self.assertEqual(rc, 0)
            parsed = json.loads(mock_print.call_args.args[0])
            self.assertTrue(parsed["ok"])
            self.assertFalse(parsed["data"]["logged_in"])

            # Plain text status returns 1 when not logged in
            with patch("builtins.print") as mock_print:
                rc = codex_session.main(["status"])
            self.assertEqual(rc, 1)

        # Standalone login via real subprocess in isolated environment
        login_script = (
            "import sys; from unittest.mock import patch; "
            f"sys.path.insert(0, {str(MOD)!r}); "
            "import codex_session; "
            f"fake = [{sys.executable!r}, '-X', 'utf8', '-B', {str(self.fake_codex)!r}]; "
            "p = patch.object(codex_session, '_codex_base_argv', return_value=fake); p.start(); "
            "raise SystemExit(codex_session.main(['login', '--device-auth']))"
        )
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", "-B", "-c", login_script],
            input="isolated-secret-token\n",
            capture_output=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("LOGIN_OK:isolated-secret-token", proc.stdout)

        # Auth written only to isolated codex-home; primary ~/.codex untouched.
        iso_auth = json.loads((self.state_dir / "codex-home" / "auth.json").read_text(encoding="utf-8"))
        self.assertEqual(iso_auth, {"token": "isolated-secret-token", "args": ["--device-auth"]})
        self.assertEqual((self.default_codex / "auth.json").read_text(encoding="utf-8"), '{"account":"primary-do-not-touch"}')

        # Status now reports logged_in = True
        with patch.object(codex_session, "_codex_base_argv", return_value=fake_base):
            after = codex_session.login_status()
            self.assertTrue(after["logged_in"])
            self.assertTrue(after["codex_home_exists"])

    def test_cross_platform_exec_mechanics(self) -> None:
        env = {"CODEX_HOME": str(self.state_dir / "codex-home"), "CODEX_SQLITE_HOME": str(self.state_dir / "codex-home")}
        # POSIX branch uses os.execvpe directly.
        with patch.object(os, "name", "posix"), patch.object(os, "execvpe", create=True) as mock_exec:
            codex_session._exec_interactive(["codex", "--no-daemon"], env)
            mock_exec.assert_called_once_with("codex", ["codex", "--no-daemon"], env)

        # Windows branch uses Popen(shell=False) and survives KeyboardInterrupt until child exits.
        fake_proc = MagicMock()
        fake_proc.wait.side_effect = [KeyboardInterrupt(), 130]
        with patch.object(os, "name", "nt"), patch.object(subprocess, "Popen", return_value=fake_proc) as mock_popen:
            rc = codex_session._exec_interactive(["codex.exe", "--no-daemon"], env)
            mock_popen.assert_called_once_with(["codex.exe", "--no-daemon"], env=env, shell=False)
            self.assertEqual(rc, 130)
            self.assertEqual(fake_proc.wait.call_count, 2)


if __name__ == "__main__":
    unittest.main()
