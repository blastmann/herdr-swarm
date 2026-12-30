"""The portable mod must work without a hub, including across independent CLI calls."""
import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import test_swarm_core as fixtures
import board
import dispatcher
import registry
import swarm
import terminals


class PortableTests(unittest.TestCase):
    setUp = fixtures.SwarmTests.setUp
    start = fixtures.SwarmTests.start
    terminal = fixtures.SwarmTests.terminal
    launch = fixtures.SwarmTests.launch
    hc = fixtures.SwarmTests.hc
    call = fixtures.SwarmTests.call
    add = fixtures.SwarmTests.add
    tick = fixtures.SwarmTests.tick

    def portable(self):
        self.start(patch.object(registry, "controller_root", return_value=None))
        # Use the actual plugin state directory for both CLI and daemon.
        self.start(patch.object(swarm, "storage", dispatcher.storage))
        self.start(patch.object(terminals, "open_panel", return_value=True))
        self.terms["t1"]["cwd"] = str(self.repo)

    def single(self, *args):
        options = ["dispatch", "--bind-self", "--request-id", "one",
                   "--agent", "agy", "--goal", "只读检查", *args]
        result = swarm.command(registry.Registry(), swarm.parser().parse_args(options))
        self.sid = result["swarm_id"]
        return result

    def test_standalone_dispatch_restores_project_without_reading_its_toml(self):
        self.portable()
        (self.repo / "config.toml").write_text("not a plugin registry", encoding="utf-8")
        self.assertFalse(board.data_home().exists())
        self.assertEqual(self.call("workspaces")["cli_permissions"], "inherit")
        self.assertFalse(self.call("snapshot")["swarms"])
        self.assertFalse(board.data_home().exists())
        self.assertRaises(registry.Refused, self.single, "--workspace-id", "arbitrary")
        self.assertRaises(registry.Refused, self.single, "--specialty", "ops_observer")
        data = self.single()
        self.assertTrue(self.single()["reused"])
        self.assertEqual(self.terms["t3"]["cwd"], str(self.repo))
        self.assertEqual(self.terms["t2"]["cwd"], str(self.repo))
        self.assertTrue(self.tick())
        self.assertEqual(self.call("board", who="t3")["workspace_id"], data["workspace_id"])
        snap = self.call("snapshot", who="")
        self.assertNotIn(str(self.repo), json.dumps(snap, ensure_ascii=False))
        self.assertNotIn(self.repo.name, json.dumps(snap, ensure_ascii=False))
        self.assertEqual([p.name for p in self.repo.iterdir()], ["config.toml"])
        self.assertTrue((board.data_home() / "dispatch" / f"{self.sid}-worker.md").is_file())
        self.terms["t1"]["cwd"] = str(self.other)
        self.assertRaises(registry.Refused, self.call, "post", "--body", "cross project")
        self.assertRaises(registry.Refused, self.single)
        self.terms = {"t8": self.terminal(8, self.other)}
        self.assertRaises(registry.Refused, self.call, "takeover", who="t8")
        self.terms["t8"]["cwd"] = str(self.repo)
        self.assertEqual(self.call("takeover", who="t8")["status"], "active")

    def test_parallel_projects_and_changed_binding(self):
        self.portable()
        self.terms["t1"]["foreground"] = {"cwd": str(self.other)}
        first = self.call("init", "--bind-self", "--goal", "first")
        self.terms["t5"] = self.terminal(5, self.repo)
        second = self.call("init", "--bind-self", "--workspace-id", "current", "--goal", "second", who="t5")
        self.assertNotEqual(first["workspace_id"], second["workspace_id"])
        self.assertEqual(len(self.call("snapshot", who="")["swarms"]), 2)
        registry.project_record(first["workspace_id"]).write_text(json.dumps(str(self.repo)), encoding="utf-8")
        self.assertRaises(registry.Refused, self.call, "board", sid=first["swarm_id"])
        self.assertEqual(len(self.call("snapshot", who="")["swarms"]), 1)

    def test_code_from_subdirectory_uses_worktree(self):
        self.portable()
        def git(*args):
            subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True)
        git("init", "-q")
        sub = self.repo / "component"
        sub.mkdir()
        (sub / "info").write_text("sample", encoding="utf-8")
        git("add", ".")
        git("commit", "-qm", "sample")
        self.terms["t1"]["cwd"] = str(sub)
        info = self.call("init", "--bind-self", "--mode", "code", "--goal", "check")
        self.sid = info["swarm_id"]
        child = self.add()
        self.assertEqual(self.terms["t2"]["cwd"], str(self.repo))
        self.assertNotEqual(self.terms[child]["cwd"], str(self.repo))
        worktree = Path(self.terms[child]["cwd"])
        self.assertTrue(worktree.is_relative_to(board.data_home() / "worktrees"))
        self.assertTrue((worktree / "component/info").is_file())
        self.assertTrue(self.tick())
        self.assertEqual(self.call("board", who=child)["mode"], "code")
        (worktree / "component/info").write_text("ready", encoding="utf-8")
        subprocess.run(["git", "commit", "-qam", "change"], cwd=worktree, check=True, capture_output=True)
        self.call("submit", "--summary", "ready", who=child)
        sha = self.call("integrate")["candidate_sha"]
        verifier = self.add("verifier", "codex", "verifier")
        self.call("verify", "--sha", sha, "--result", "pass", "--evidence", "ok", who=verifier)
        self.call("complete", "--sha", sha, "--summary", "complete")
        self.assertEqual(self.call("status")["status"], "completed")
        self.assertEqual((sub / "info").read_text(encoding="utf-8"), "sample")

    def test_old_managed_state_is_reused(self):
        board.data_home().mkdir()
        previous = board.data_home() / "example.sqlite3"
        with patch.object(board, "database_path", return_value=previous):
            with board.connect_db() as db:
                self.assertTrue(db.execute("SELECT 1 FROM swarms").fetchall() == [])
        with patch.object(board, "installation", return_value={"hub": str(self.hub)}):
            self.assertEqual(board.database_path(), previous)
            with board.connect_db(read=True) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM swarms").fetchone()[0], 0)
            self.assertFalse((board.data_home() / "swarm.sqlite3").exists())

    def test_board_privacy(self):
        for secret in ("contact@" + "sample.invalid", "github_pat_" + "x" * 32,
                       "secret: value", "Bearer test", "//" + "private" + "/file"):
            with self.subTest(kind=secret[:2]):
                self.assertRaises(registry.Refused, board.note, secret)
        self.assertEqual(board.note("@worker please review"), "@worker please review")

    def test_managed_missing_alias_is_rejected(self):
        self.assertRaises(registry.Refused, self.call, "init", "--bind-self", "--goal", "test")
        self.assertRaises(registry.Refused, self.single)
