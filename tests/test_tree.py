"""Herdr native tree visibility, external root-plan, switch linkage, and completed-research snapshot."""
from pathlib import Path
import os
import re
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mods/swarm"))
import test_swarm_core as fixtures
import board
import registry
from registry import Refused
import swarm
import terminals


class RootPlanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.hub = Path(self.tmp.name).resolve() / "控制 台" / "sample console"
        self.other = Path(self.tmp.name).resolve() / "其他 项目"
        self.hub.mkdir(parents=True)
        self.other.mkdir(parents=True)
        self.config = self.hub / "config.toml"
        self.base_config = """version = 1
[swarm]
auto_open_board = false
allowed_agents = ["codex", "agy"]
[workspaces.demo]
path = "../../其他 项目"
access = "read"
"""
        self.config.write_text(self.base_config, encoding="utf-8")
        clean_env = {k: v for k, v in os.environ.items()
                     if k != "HC_TERMINAL_ID" and not k.upper().startswith(("GIT_", "HERDR_"))}
        clean_env["HERDR_SWARM_HOME"] = str(Path(self.tmp.name).resolve() / "本地数据")
        self.start(patch.dict(os.environ, clean_env, clear=True))
        self.start(patch.object(registry, "controller_root", return_value=self.hub))
        self.start(patch.object(terminals, "HC", "hc"))
        self.terms = {}
        self.spaces = []
        self.app_available = True
        self.app_error = False
        self.start(patch.object(terminals, "hc", side_effect=self._hc))
        self.start(patch.object(terminals, "run", side_effect=self._run))
        self.start(patch.object(terminals.shutil, "which", side_effect=self._which))

    def start(self, p):
        self.addCleanup(p.stop)
        return p.start()

    def _which(self, name):
        if name == "herdr-app":
            return "herdr-app" if self.app_available else None
        return None

    def _run(self, argv, timeout=15):
        if argv and argv[0] == "herdr-app" and argv[1:2] == ["ls"]:
            if self.app_error:
                raise Refused("window unavailable", "unconfirmed")
            return {"spaces": self.spaces}
        raise AssertionError(f"unexpected subprocess run: {argv!r}")

    def _hc(self, cmd, *args):
        if cmd == "ls":
            return {"terminals": [
                {"address": t["address"], "name": t.get("name", ""), "state": t["state"]}
                for t in self.terms.values()
            ]}
        if cmd == "get":
            addr = args[0]
            if addr not in self.terms:
                raise Refused("offline")
            return self.terms[addr]
        raise AssertionError(f"unexpected hc call: {cmd!r} {args!r}")

    def make_term(self, addr, cwd, *, app="codex", parent=None, state="live", labels=None):
        return {
            "address": addr,
            "name": addr,
            "state": state,
            "parent": parent,
            "cwd": str(cwd),
            "created_ms": 1000,
            "turn": 0,
            "status": {"app": app, "state": "idle"},
            "labels": dict(labels or {}),
        }

    def run_cli(self, *args, env_override=None):
        ctx = patch.dict(os.environ, env_override) if env_override is not None else patch.dict(os.environ, {})
        with ctx:
            return swarm.command(registry.Registry(), swarm.parser().parse_args(list(args)))

    def test_unique_visible_space_selection_and_argv_contract(self):
        self.terms["t1"] = self.make_term("t1", self.hub)
        self.terms["t2"] = self.make_term("t2", self.other)
        self.spaces = [
            {
                "id": "sp-other",
                "name": "sample console",
                "active": True,
                "folder": str(self.other),
                "machine": None,
                "tabs": [{"id": "t-existing-other", "terminals": [{"terminal": "t2"}]}],
            },
            {
                "id": "sp-remote",
                "name": "sample console",
                "active": False,
                "folder": str(self.hub),
                "machine": "remote-box",
                "tabs": [],
            },
            {
                "id": "sp-hub",
                "name": "unrelated-title",
                "active": False,
                "folder": "",
                "machine": None,
                "tabs": [{"id": "t-user-tab", "terminals": [{"terminal": "t1"}]}],
            },
        ]
        fake_mod = types.SimpleNamespace(root_program=lambda reg: ["codex-bin", "--no-daemon"])
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            plan = self.run_cli("root-plan")

        self.assertEqual(plan["space_id"], "sp-hub")
        self.assertFalse(plan["dedicated_space"])
        self.assertEqual(plan["mount_certainty"], "verified_space")
        self.assertEqual(plan["mount_source"], "herdr_app")
        self.assertEqual(plan["mount_reason"], "unique_match")
        self.assertTrue(plan["window_visible"])
        self.assertTrue(plan["append_brief_as_arg"])
        self.assertRegex(plan["tab_id"], r"^t-[0-9a-f]{32}$")
        self.assertNotEqual(plan["tab_id"], "t-user-tab")
        self.assertEqual(
            plan["argv"],
            [
                "hc", "run", "--bg", "--json", "--no-parent",
                "--cwd", str(self.hub),
                "--label", "herdr.space=sp-hub",
                "--label", f"herdr.tab={plan['tab_id']}",
                "--",
                "codex-bin", "--no-daemon",
            ],
        )
        # Never creates SQLite DB on read-only root-plan.
        self.assertFalse((board.data_home() / "swarm.sqlite3").exists())

    def test_ambiguity_ignores_display_name_and_focus_and_uses_dedicated_space(self):
        self.spaces = [
            {"id": "sp-1", "name": "sample console", "active": True, "folder": str(self.hub), "machine": None, "tabs": []},
            {"id": "sp-2", "name": "secondary", "active": False, "folder": str(self.hub), "machine": None, "tabs": []},
        ]
        fake_mod = types.SimpleNamespace(root_program=lambda reg: ["codex", "--no-daemon"])
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            first = self.run_cli("root-plan")
            second = self.run_cli("root-plan")

        expected_dedicated = terminals.dedicated_space_id(self.hub)
        self.assertEqual(first["space_id"], expected_dedicated)
        self.assertEqual(second["space_id"], expected_dedicated)
        self.assertNotEqual(first["tab_id"], second["tab_id"])
        self.assertTrue(first["dedicated_space"])
        self.assertEqual(first["mount_certainty"], "dedicated_space")
        self.assertEqual(first["mount_reason"], "ambiguous_spaces")
        self.assertNotIn("控制", first["space_id"])
        self.assertNotIn("sample console", first["space_id"])

        # Reusing an existing dedicated space when it is the only match.
        self.spaces = [
            {"id": expected_dedicated, "name": "Swarm", "active": False, "folder": "", "machine": None, "tabs": []},
        ]
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            reused = self.run_cli("root-plan")
        self.assertEqual(reused["space_id"], expected_dedicated)
        self.assertEqual(reused["mount_reason"], "reused_dedicated_space")

    def test_empty_window_and_headless_core_fallback(self):
        fake_mod = types.SimpleNamespace(root_program=lambda reg: ["codex", "--no-daemon"])
        # Case 1: Empty window, unique verified local root label in Core.
        self.spaces = []
        self.terms["root1"] = self.make_term("root1", self.hub, labels={"herdr.space": "sp-core-root"})
        # Child terminal at hub with another space label must be ignored.
        self.terms["child1"] = self.make_term(
            "child1", self.hub, parent="root1", labels={"hm.swarm": "sw-12345678", "herdr.space": "sp-wrong"}
        )
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            plan = self.run_cli("root-plan")
        self.assertEqual(plan["space_id"], "sp-core-root")
        self.assertFalse(plan["window_visible"])
        self.assertEqual(plan["mount_certainty"], "verified_root_label")
        self.assertEqual(plan["mount_source"], "core_root_label")
        self.assertEqual(plan["mount_reason"], "unique_root_label")

        # Case 2: No window (herdr-app ls fails) and two conflicting root labels -> dedicated space.
        self.app_error = True
        self.terms["root2"] = self.make_term("root2", self.hub, app="agy", labels={"herdr.space": "sp-other-root"})
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            ambiguous = self.run_cli("root-plan")
        self.assertEqual(ambiguous["space_id"], terminals.dedicated_space_id(self.hub))
        self.assertFalse(ambiguous["window_visible"])
        self.assertEqual(ambiguous["mount_certainty"], "dedicated_space")
        self.assertEqual(ambiguous["mount_reason"], "ambiguous_root_labels")

        # Case 3: No herdr-app binary and no live roots -> dedicated space, Core remains usable.
        self.app_available = False
        self.app_error = False
        self.terms = {}
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            headless = self.run_cli("root-plan")
        self.assertEqual(headless["space_id"], terminals.dedicated_space_id(self.hub))
        self.assertFalse(headless["window_visible"])
        self.assertEqual(headless["mount_certainty"], "dedicated_space")
        self.assertEqual(headless["mount_reason"], "app_unavailable")

    def test_child_identity_and_external_checks(self):
        fake_mod = types.SimpleNamespace(root_program=lambda reg: ["codex", "--no-daemon"])
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            # Forged, remote, member, or active root HC_TERMINAL_ID must all be refused.
            for fake_id in ("t1", "remote/t1", "forged-id", "  t9  "):
                with self.assertRaises(Refused):
                    self.run_cli("root-plan", env_override={"HC_TERMINAL_ID": fake_id})

        # Child terminal inside a visible space must not match that space as a hub root.
        self.terms["child"] = self.make_term(
            "child", self.hub, parent="root", labels={"hm.swarm": "sw-12345678", "hm.member": "api"}
        )
        self.spaces = [
            {
                "id": "sp-child-only",
                "name": "sample console",
                "active": True,
                "folder": "",
                "machine": None,
                "tabs": [{"id": "t-1", "terminals": [{"terminal": "child"}]}],
            }
        ]
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            plan = self.run_cli("root-plan")
        self.assertEqual(plan["space_id"], terminals.dedicated_space_id(self.hub))
        self.assertEqual(plan["mount_reason"], "no_matching_space")

        # Codex not authorized in allowed_agents -> refused.
        self.config.write_text(
            self.base_config.replace('["codex", "agy"]', '["agy"]'),
            encoding="utf-8",
        )
        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            with self.assertRaises(Refused):
                self.run_cli("root-plan")

    def test_paths_with_spaces_and_isolate_switch_linkage(self):
        seen_flags = []

        def fake_root_program(reg):
            flag = bool(getattr(reg, "isolate_codex_sessions", False))
            seen_flags.append(flag)
            if flag:
                return ["C:/Program Files/Python/python.exe", "-X", "utf8", "-B",
                        "C:/My Dir/codex_session.py", "exec", "--", "codex", "--no-daemon"]
            return ["codex", "--no-daemon"]

        fake_mod = types.SimpleNamespace(root_program=fake_root_program)

        with patch.dict(sys.modules, {"codex_session": fake_mod}):
            reg_off = registry.Registry()
            object.__setattr__(reg_off, "isolate_codex_sessions", False) if hasattr(reg_off, "__slots__") else setattr(reg_off, "isolate_codex_sessions", False)
            ws_off = swarm.command(reg_off, swarm.parser().parse_args(["workspaces"]))
            plan_off = swarm.command(reg_off, swarm.parser().parse_args(["root-plan"]))

            reg_on = registry.Registry()
            setattr(reg_on, "isolate_codex_sessions", True)
            ws_on = swarm.command(reg_on, swarm.parser().parse_args(["workspaces"]))
            plan_on = swarm.command(reg_on, swarm.parser().parse_args(["root-plan"]))

        self.assertFalse(ws_off["isolate_codex_sessions"])
        self.assertFalse(plan_off["isolate_codex_sessions"])
        self.assertEqual(plan_off["argv"][plan_off["argv"].index("--") + 1:], ["codex", "--no-daemon"])

        self.assertTrue(ws_on["isolate_codex_sessions"])
        self.assertTrue(plan_on["isolate_codex_sessions"])
        self.assertEqual(
            plan_on["argv"][plan_on["argv"].index("--") + 1:],
            ["C:/Program Files/Python/python.exe", "-X", "utf8", "-B",
             "C:/My Dir/codex_session.py", "exec", "--", "codex", "--no-daemon"],
        )
        self.assertEqual(plan_on["argv"][plan_on["argv"].index("--cwd") + 1], str(self.hub))
        self.assertEqual(seen_flags, [False, True])

    def test_missing_codex_session_module_fails_closed(self):
        with patch.dict(sys.modules, {"codex_session": None}), \
             patch.object(terminals, "program", side_effect=AssertionError("must not fall back to global program")):
            for flag in (True, False):
                reg = registry.Registry()
                setattr(reg, "isolate_codex_sessions", flag)
                with self.assertRaises(Refused):
                    swarm.command(reg, swarm.parser().parse_args(["root-plan"]))


class SnapshotCompletedResearchTests(unittest.TestCase):
    setUp = fixtures.SwarmTests.setUp
    start = fixtures.SwarmTests.start
    terminal = fixtures.SwarmTests.terminal
    launch = fixtures.SwarmTests.launch
    hc = fixtures.SwarmTests.hc
    call = fixtures.SwarmTests.call
    begin = fixtures.SwarmTests.begin
    add = fixtures.SwarmTests.add

    def _complete_research_swarm(self):
        sid = self.begin("research", "research")
        worker = self.add("api", "agy", "worker")
        self.call("submit", "--summary", "调研结论", who=worker)
        sha = self.call("integrate")["candidate_sha"]
        verifier = self.add("verifier", "codex", "verifier")
        self.call("verify", "--sha", sha, "--result", "pass", "--evidence", "已核对", who=verifier)
        self.call("complete", "--sha", sha, "--summary", "完成")
        return sid

    def test_completed_research_visible_after_read_to_worktree_and_strict_rejections(self):
        completed_sid = self._complete_research_swarm()
        # Start a second active research swarm on a separate controller terminal.
        self.terms["t9"] = self.terminal(9, self.hub)
        active_sid = self.begin("research", "research", who="t9")

        with board.connect_db(read=True) as db:
            before_fp = db.execute("SELECT fingerprint FROM swarms WHERE swarm_id=?", (completed_sid,)).fetchone()[0]

        # Upgrade workspace access from read -> worktree (same alias, same dir, same policy).
        upgraded = self.content.replace("path='../项目乙'\naccess='read'", "path='../项目乙'\naccess='worktree'")
        self.config.write_text(upgraded, encoding="utf-8")

        reg = registry.Registry()
        snap = swarm.command(reg, swarm.parser().parse_args(["snapshot", "--swarm", completed_sid]))
        visible_ids = [s["swarm_id"] for s in snap["swarms"]]
        self.assertIn(completed_sid, visible_ids)
        self.assertNotIn(active_sid, visible_ids)
        self.assertEqual(snap["activeSwarm"]["swarm_id"], completed_sid)
        # Original Registry object and DB must remain untouched.
        self.assertEqual(reg.projects["research"]["access"], "worktree")
        with board.connect_db(read=True) as db:
            after_fp = db.execute("SELECT fingerprint FROM swarms WHERE swarm_id=?", (completed_sid,)).fetchone()[0]
        self.assertEqual(before_fp, after_fp)

        # Active research swarm must NOT be readable via snapshot or board.
        with self.assertRaises(Refused):
            swarm.command(reg, swarm.parser().parse_args(["snapshot", "--swarm", active_sid]))
        with self.assertRaises(Refused):
            self.call("board", sid=active_sid, who="t9")
        # Execution path project() on completed_sid still enforces strict fingerprint.
        with self.assertRaises(Refused):
            self.call("board", sid=completed_sid, who="t1")

        # Policy change -> rejected even for completed research.
        policy_changed = upgraded.replace("[swarm]", "[swarm]\nmax_workers=1")
        self.config.write_text(policy_changed, encoding="utf-8")
        self.assertEqual(self.call("snapshot", who="")["swarms"], [])

        # Directory change -> rejected even for completed research.
        dir_changed = upgraded.replace("path='../项目乙'", "path='../示例 项目'")
        self.config.write_text(dir_changed, encoding="utf-8")
        self.assertEqual(self.call("snapshot", who="")["swarms"], [])

        # Revocation -> rejected even for completed research.
        revoked = upgraded.split("[workspaces.research]")[0]
        self.config.write_text(revoked, encoding="utf-8")
        self.assertEqual(self.call("snapshot", who="")["swarms"], [])


if __name__ == "__main__":
    unittest.main()
