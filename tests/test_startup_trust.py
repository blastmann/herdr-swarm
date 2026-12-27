"""Tests for strict one-shot startup folder-trust confirmation on managed code worktrees."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mods/swarm"))
import board
import codex_session
import dispatcher
import gitflow
import registry
from registry import Refused
import startup_trust
import swarm
import terminals


def _agy_folder_screen(path_str: str) -> str:
    return "\n".join([
        "Accessing workspace:",
        path_str,
        "Do you trust the contents of this project?",
        "Antigravity CLI requires permission to read, edit, and execute files here.",
        "> Yes, I trust this folder",
        "No, exit",
        "↑/↓ Navigate · enter Confirm",
    ])


def _codex_folder_screen(path_str: str) -> str:
    return "\n".join([
        "Folder access",
        path_str,
        "Trust this folder?",
        "Codex can read, edit, and run files here, subject to your permission settings.",
        "Folder settings can run code automatically, even without a model request.",
        "Continue only if you trust these files. Your trust decision will be saved.",
        "› 1. Trust and continue",
        "2. Quit",
        "enter continue · esc quit",
    ])


def _synthetic_classify(agent: str, text: str, expected_path: str) -> str:
    if not isinstance(text, str) or not text.strip():
        return "unknown"
    if "Sign in" in text or "Please log in" in text:
        return "login"
    if agent == "agy" and text == _agy_folder_screen(expected_path):
        return "folder"
    if agent == "codex" and text == _codex_folder_screen(expected_path):
        return "folder"
    return "unknown"


class StartupTrustTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.hub = Path(self.tmp.name).resolve() / "hub"
        self.repo = self.hub.parent / "demo-repo"
        self.other = self.hub.parent / "research-dir"
        self.bin_dir = self.hub.parent / "bin"
        self.fake_bin = self.hub.parent / "fake-bin"
        self.hub.mkdir()
        self.repo.mkdir()
        self.other.mkdir()
        self.bin_dir.mkdir()
        self.fake_bin.mkdir()
        self.agy_bin = self.bin_dir / ("agy.exe" if os.name == "nt" else "agy")
        self.codex_bin = self.bin_dir / ("codex.exe" if os.name == "nt" else "codex")
        self.fake_agy = self.fake_bin / self.agy_bin.name
        self.fake_codex = self.fake_bin / self.codex_bin.name
        for binary in (self.agy_bin, self.codex_bin, self.fake_agy, self.fake_codex):
            binary.write_text("", encoding="utf-8")
        self.config = self.hub / "config.toml"
        self.base_config = (
            "version = 1\n"
            "[swarm]\n"
            "auto_open_board = false\n"
            "cli_permissions = 'full'\n"
            "auto_trust_worktrees = true\n"
            "isolate_codex_sessions = true\n"
            "[workspaces.demo]\n"
            "path = '../demo-repo'\n"
            "access = 'worktree'\n"
            "[workspaces.research]\n"
            "path = '../research-dir'\n"
            "access = 'read'\n"
        )
        self.config.write_text(self.base_config, encoding="utf-8")

        fake_env = {
            "HC_TERMINAL_ID": "t1",
            "HERDR_SWARM_HOME": str(self.hub.parent / "state"),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.test",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.test",
        }
        clean_env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("GIT_", "HERDR_"))}
        self._start(patch.dict(os.environ, {**clean_env, **fake_env}, clear=True))
        self._start(patch.object(registry, "controller_root", return_value=self.hub))
        worktrees_dir = str(self.hub.parent / "worktrees")
        self._start(patch.object(swarm, "storage", return_value=worktrees_dir))
        self._start(patch.object(dispatcher, "storage", return_value=worktrees_dir))

        # Initialize real git repository for code-mode worktrees.
        self._git(self.repo, "init", "-q")
        (self.repo / "app.txt").write_text("initial\n", encoding="utf-8")
        self._git(self.repo, "add", "--", "app.txt")
        self._git(self.repo, "commit", "-m", "initial")
        self.base_sha = gitflow.baseline(self.repo)

        self.terms: dict[str, dict] = {"t1": self._make_term(1, self.hub, agent="codex")}
        self.screens: dict[str, dict] = {}
        self.screen_reads: list[str] = []
        self.enter_calls: list[str] = []
        self.enter_side_effect = None
        self.read_side_effect = None

        self._start(patch.object(terminals, "hc", side_effect=self._hc))
        self._start(patch.object(terminals, "program", side_effect=self._program))
        self._start(patch.object(terminals, "launch", side_effect=self._launch))
        self.send = self._start(patch.object(terminals, "send", return_value={"started": True}))

        # Use real startup_prompt.classify when integrated; fallback only on isolated branch.
        try:
            import startup_prompt as _real_prompt
            assert callable(_real_prompt.classify)
        except ImportError:
            self.prompt_mod = types.ModuleType("startup_prompt")
            self.prompt_mod.classify = _synthetic_classify
            self._start(patch.dict(sys.modules, {"startup_prompt": self.prompt_mod}))
        self.sid: str | None = None

    def _start(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    def _git(self, cwd: Path, *args: str) -> str:
        res = subprocess.run(["git", *args], cwd=cwd, capture_output=True, encoding="utf-8", check=True)
        return res.stdout.strip()

    def _program(self, agent: str, permissions: str = "inherit") -> list[str]:
        flags = terminals.permission_flags(agent, permissions)
        if agent == "agy":
            return [str(self.agy_bin), *flags]
        return [str(self.codex_bin), "--no-daemon", *flags]

    def _make_term(self, index: int, folder: Path, *, agent: str = "codex", parent: str | None = None,
                   sid: str = "", member: str = "", argv: list[str] | None = None) -> dict:
        pid = 2000 + index
        now_ms = int(time.time() * 1000) - 5000 + index
        return {
            "address": f"t{index}",
            "name": f"{sid}-{member}"[:32] if sid else f"root-{index}",
            "state": "live",
            "parent": parent,
            "cwd": str(folder),
            "created_ms": now_ms,
            "turn": 0,
            "pid": pid,
            "foreground": {"pid": pid, "cwd": str(folder)},
            "die_with_parent": bool(parent),
            "keep": False,
            "screen": "exact",
            "argv": list(argv or [agent]),
            "status": {"app": agent, "state": "idle"},
            "labels": {"hm.protocol": "4", "hm.swarm": sid, "hm.member": member} if sid else {},
        }

    def _hc(self, cmd: str, *args, timeout: int = 15):
        if cmd == "ls":
            return {"terminals": [{k: t[k] for k in ("address", "name", "state")} for t in self.terms.values()]}
        if cmd == "get":
            addr = args[0]
            if addr not in self.terms:
                raise Refused("offline")
            return self.terms[addr]
        if cmd == "read":
            addr = args[-1]
            self.screen_reads.append(addr)
            if self.read_side_effect is not None:
                return self.read_side_effect(addr)
            return self.screens.get(addr, {"how": "screen", "complete": True, "text": ""})
        if cmd == "keys":
            addr, key_name = args[0], args[1]
            self.assertEqual(key_name, "enter")
            self.enter_calls.append(addr)
            if self.enter_side_effect is not None:
                return self.enter_side_effect(addr)
            return {"ok": True}
        raise AssertionError(f"unexpected hc command: {cmd} {args}")

    def _launch(self, parent: dict, sid: str, member: str, cwd: str, argv: list[str]) -> dict:
        if member == "dispatcher":
            agent = "python"
        elif Path(argv[0]).stem.lower() == "agy":
            agent = "antigravity"
        else:
            agent = "codex"
        term = self._make_term(
            len(self.terms) + 1,
            Path(cwd),
            agent=agent,
            parent=parent["address"],
            sid=sid,
            member="dispatcher-v4" if member == "dispatcher" else member,
            argv=argv,
        )
        term["labels"]["hm.member"] = member
        self.terms[term["address"]] = term
        return term

    def _call(self, cmd: str, *args: str, who: str = "t1"):
        arglist = [cmd, *args]
        if cmd not in ("init", "snapshot", "workspaces"):
            arglist += ["--swarm", self.sid]
        with patch.dict(os.environ, {"HC_TERMINAL_ID": who}):
            return swarm.command(registry.Registry(), swarm.parser().parse_args(arglist))

    def _begin(self, workspace: str = "demo", mode: str = "code") -> str:
        data = self._call("init", "--bind-self", "--workspace-id", workspace, "--mode", mode, "--goal", "测试目标")
        self.sid = data["swarm_id"]
        return self.sid

    def _add(self, name: str = "api", agent: str = "agy", role: str = "worker") -> str:
        self._call("add", "--name", name, "--agent", agent, "--role", role, "--brief", "执行任务")
        return list(self.terms)[-1]

    def _tick(self):
        with board.connect_db() as db:
            return dispatcher.tick(db, self.sid, swarm.query(db, self.sid)["dispatcher"])

    def _write_config(self, **overrides) -> None:
        cfg = {
            "auto_open_board": "false",
            "cli_permissions": "'full'",
            "auto_trust_worktrees": "true",
            "isolate_codex_sessions": "true",
            **overrides,
        }
        body = (
            "version = 1\n"
            "[swarm]\n"
            + "".join(f"{k} = {v}\n" for k, v in cfg.items())
            + "[workspaces.demo]\npath = '../demo-repo'\naccess = 'worktree'\n"
            + "[workspaces.research]\npath = '../research-dir'\naccess = 'read'\n"
        )
        self.config.write_text(body, encoding="utf-8")

    # --- Config & fingerprint ---

    def test_config_default_strict_bool_and_fingerprint_unchanged(self):
        self.config.write_text(
            "version = 1\n[swarm]\nauto_open_board = false\n[workspaces.demo]\npath = '../demo-repo'\naccess = 'worktree'\n",
            encoding="utf-8",
        )
        reg_default = registry.Registry()
        self.assertFalse(reg_default.auto_trust_worktrees)
        fp_default = reg_default.resolve("demo", "code").fingerprint
        self.assertFalse(self._call("workspaces")["auto_trust_worktrees"])

        self._write_config(auto_trust_worktrees="true")
        reg_enabled = registry.Registry()
        self.assertTrue(reg_enabled.auto_trust_worktrees)
        self.assertEqual(reg_enabled.resolve("demo", "code").fingerprint, fp_default)
        self.assertTrue(self._call("workspaces")["auto_trust_worktrees"])

        for bad in ("1", "0", "'true'", "[]"):
            self._write_config(auto_trust_worktrees=bad)
            with self.assertRaises(Refused):
                registry.Registry()

    # --- Happy paths (agy worker, agy verifier, isolated codex) ---

    def test_agy_worker_auto_trust_once_then_deliver_and_sanitized_audit(self):
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [child])
        self.send.assert_not_called()

        # Verify sanitized audit file and journal event contain no paths or screen text.
        audit_file = self.hub / ".homeManager" / "dispatch" / f"{self.sid}-api.md"
        audit_text = audit_file.read_text(encoding="utf-8")
        self.assertIn("自动确认一次目录信任", audit_text)
        self.assertNotIn(term["cwd"], audit_text)
        self.assertNotIn("Do you trust", audit_text)

        snap = self._call("snapshot")
        trust_events = [e for e in snap["activeSwarm"]["events"] if e["kind"] == "startup_trust"]
        self.assertEqual(len(trust_events), 1)
        self.assertNotIn(term["cwd"], trust_events[0]["summary"])

        # Subsequent tick while still blocked must NOT re-send enter or re-read screen.
        reads_before = len(self.screen_reads)
        self._tick()
        self.assertEqual(self.enter_calls, [child])
        self.assertEqual(len(self.screen_reads), reads_before)
        self.assertEqual(
            self._call("snapshot")["members"][1]["delivery_error"],
            startup_trust.REASON_FOLDER,
        )

        # Once terminal becomes idle, normal delivery and ack proceed unblocked.
        term["status"]["state"] = "idle"
        self._tick()
        self.assertEqual(self.send.call_count, 1)
        unread = self._call("inbox", who=child)["unread"]
        self.assertEqual(self._call("ack", "--through", str(unread[0]["seq"]), who=child)["acknowledged"], 1)

    def test_agy_verifier_auto_trust_matches_candidate_sha(self):
        self._begin(mode="code")
        worker = self._add("api", "agy")
        w_cwd = Path(self.terms[worker]["cwd"])
        (w_cwd / "feature.txt").write_text("ok\n", encoding="utf-8")
        self._git(w_cwd, "add", "--", "feature.txt")
        self._git(w_cwd, "commit", "-m", "feature")
        self._call("submit", "--summary", "完成功能", who=worker)
        self._call("integrate")

        verifier = self._add("verifier", "agy", "verifier")
        v_term = self.terms[verifier]
        v_term["status"]["state"] = "blocked"
        self.screens[verifier] = {"how": "screen", "complete": True, "text": _agy_folder_screen(v_term["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [verifier])

    def test_codex_requires_isolated_sessions_and_launcher_argv(self):
        self._write_config(isolate_codex_sessions="false")
        self._begin(mode="code")
        c1 = self._add("api", "codex")
        t1 = self.terms[c1]
        t1["status"]["state"] = "blocked"
        self.screens[c1] = {"how": "screen", "complete": True, "text": _codex_folder_screen(t1["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [])
        self.assertEqual(self._call("snapshot")["members"][1]["delivery_error"], startup_trust.REASON_FOLDER)

        # Enable isolation and launch a second Codex worker via codex_session.py launcher.
        self._write_config(isolate_codex_sessions="true")
        c2 = self._add("ui", "codex")
        t2 = self.terms[c2]
        t2["status"]["state"] = "blocked"
        self.screens[c2] = {"how": "screen", "complete": True, "text": _codex_folder_screen(t2["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [c2])

    # --- Failure persistence & revive ---

    def test_failed_enter_persists_no_retry_and_revive_gets_fresh_binding(self):
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
        self.enter_side_effect = lambda _addr: (_ for _ in ()).throw(Refused("send failed", "unconfirmed"))

        self._tick()
        self.assertEqual(self.enter_calls, [child])
        self.assertEqual(self._call("snapshot")["members"][1]["delivery_error"], startup_trust.REASON_FOLDER)

        # Even after clearing side effect (simulating restart), never retry for same launch binding.
        self.enter_side_effect = None
        reads_before = len(self.screen_reads)
        self._tick()
        self.assertEqual(self.enter_calls, [child])
        self.assertEqual(len(self.screen_reads), reads_before)

        # Mark old terminal exited, revive gets a new terminal binding and succeeds once.
        term.update(state="finished", name="")
        self._call("revive", "--name", "api")
        revived = list(self.terms)[-1]
        r_term = self.terms[revived]
        r_term["status"]["state"] = "blocked"
        self.screens[revived] = {"how": "screen", "complete": True, "text": _agy_folder_screen(r_term["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [child, revived])

    # --- Policy, role, mode, running-state negative tests ---

    def test_disabled_switch_inherit_permissions_research_mode_and_running_never_auto_confirm(self):
        # 1) auto_trust_worktrees = false
        self._write_config(auto_trust_worktrees="false")
        self._begin(mode="code")
        c1 = self._add("api", "agy")
        t1 = self.terms[c1]
        t1["status"]["state"] = "blocked"
        self.screens[c1] = {"how": "screen", "complete": True, "text": _agy_folder_screen(t1["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])
        self.assertEqual(self._call("snapshot")["members"][1]["delivery_error"], startup_trust.REASON_FOLDER)
        reads_after = len(self.screen_reads)
        self._tick()
        self.assertEqual(len(self.screen_reads), reads_after)

        # 2) cli_permissions = inherit
        self._write_config(cli_permissions="'inherit'", auto_trust_worktrees="true")
        c2 = self._add("ui", "agy")
        t2 = self.terms[c2]
        t2["status"]["state"] = "blocked"
        self.screens[c2] = {"how": "screen", "complete": True, "text": _agy_folder_screen(t2["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])

        # 3) Running member (delivered / acked) stays manual "运行中待确认" and never reads screen.
        self._write_config(cli_permissions="'full'", auto_trust_worktrees="true")
        t1["status"]["state"] = "idle"
        self._tick()
        self.assertEqual(self.send.call_count, 1)
        reads_before = len(self.screen_reads)
        t1["status"]["state"] = "blocked"
        self._tick()
        self.assertEqual(self.enter_calls, [])
        self.assertEqual(len(self.screen_reads), reads_before)
        self.assertIn("运行中待确认", self._call("snapshot")["members"][1]["delivery_error"])

    def test_research_mode_never_auto_confirms(self):
        self._begin(workspace="research", mode="research")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}

        self._tick()
        self.assertEqual(self.enter_calls, [])
        self.assertEqual(self._call("snapshot")["members"][1]["delivery_error"], startup_trust.REASON_FOLDER)

    # --- Revocation, spoofing, foreground, argv, draft ---

    def test_revoked_config_mid_check_blocks_enter(self):
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        valid_screen = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}

        def revoke_on_read(_addr):
            self._write_config(auto_trust_worktrees="false")
            return valid_screen

        self.read_side_effect = revoke_on_read
        self._tick()
        self.assertEqual(self.enter_calls, [])

    def test_spoofed_identity_foreground_argv_protocol_or_draft_rejected(self):
        cases = [
            ("wrong_protocol", lambda t: t["labels"].__setitem__("hm.protocol", "3")),
            ("wrong_name", lambda t: t.__setitem__("name", "other-name")),
            ("keep_true", lambda t: t.__setitem__("keep", True)),
            ("die_with_parent_false", lambda t: t.__setitem__("die_with_parent", False)),
            ("foreground_child", lambda t: t["foreground"].__setitem__("pid", t["pid"] + 99)),
            ("extra_argv", lambda t: t.__setitem__("argv", [str(self.agy_bin), "--dangerously-skip-permissions", "--extra"])),
            ("spoofed_same_name_agy", lambda t: t.__setitem__("argv", [str(self.fake_agy), "--dangerously-skip-permissions"])),
            ("draft_present", lambda t: t.__setitem__("draft", "y")),
            ("nonzero_turn", lambda t: t.__setitem__("turn", 1)),
        ]
        for label, mutate in cases:
            with self.subTest(case=label):
                self.setUp()
                self._begin(mode="code")
                child = self._add("api", "agy")
                term = self.terms[child]
                term["status"]["state"] = "blocked"
                self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
                mutate(term)
                self._tick()
                self.assertEqual(self.enter_calls, [], f"case {label} should not send enter")

        # Spoofed same-name codex executable path inside launcher argv must also be rejected.
        self.setUp()
        self._begin(mode="code")
        c_codex = self._add("api", "codex")
        t_codex = self.terms[c_codex]
        t_codex["status"]["state"] = "blocked"
        t_codex["argv"][7] = str(self.fake_codex)
        self.screens[c_codex] = {"how": "screen", "complete": True, "text": _codex_folder_screen(t_codex["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])

    def test_startup_time_window_rejects_expired_missing_and_future_created_ms(self):
        now_ms = int(time.time() * 1000)
        for label, created_ms in (
            ("expired", now_ms - int((startup_trust.MAX_STARTUP_AGE_SECONDS + 10) * 1000)),
            ("missing", None),
            ("zero", 0),
            ("future", now_ms + 15000),
        ):
            with self.subTest(case=label):
                self.setUp()
                self._begin(mode="code")
                child = self._add("api", "agy")
                term = self.terms[child]
                term["created_ms"] = created_ms
                if created_ms is not None and created_ms > 0:
                    # Keep member binding aligned to test the time window gate itself.
                    with board.connect_db() as db:
                        new_key = terminals.key(term)
                        db.execute(
                            "UPDATE members SET terminal_address=? WHERE swarm_id=? AND name='api'",
                            (new_key, self.sid),
                        )
                        db.execute(
                            "UPDATE startup_trust SET binding=? WHERE swarm_id=? AND member_name='api'",
                            (new_key, self.sid),
                        )
                term["status"]["state"] = "blocked"
                self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
                self._tick()
                self.assertEqual(self.enter_calls, [], f"time window case {label} must not send enter")

    # --- Dirty worktree, mismatched HEAD, wrong path, dangerous configs ---

    def test_dirty_worktree_mismatched_head_and_wrong_cwd_rejected(self):
        # Dirty worktree
        self._begin(mode="code")
        c1 = self._add("api", "agy")
        t1 = self.terms[c1]
        (Path(t1["cwd"]) / "untracked.txt").write_text("dirty\n", encoding="utf-8")
        t1["status"]["state"] = "blocked"
        self.screens[c1] = {"how": "screen", "complete": True, "text": _agy_folder_screen(t1["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])

        # Committed extra HEAD not matching assigned baseline
        self._git(Path(t1["cwd"]), "add", "--", "untracked.txt")
        self._git(Path(t1["cwd"]), "commit", "-m", "unexpected head")
        c2 = self._add("ui", "agy")
        t2 = self.terms[c2]
        (Path(t2["cwd"]) / "extra.txt").write_text("x\n", encoding="utf-8")
        self._git(Path(t2["cwd"]), "add", "--", "extra.txt")
        self._git(Path(t2["cwd"]), "commit", "-m", "drift")
        t2["status"]["state"] = "blocked"
        self.screens[c2] = {"how": "screen", "complete": True, "text": _agy_folder_screen(t2["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])

    def test_wrong_cwd_and_dangerous_project_configs_rejected(self):
        for dangerous in (
            ".agent",
            ".agents",
            ".gemini",
            ".antigravity",
            ".codex",
            ".mcp.json",
            "mcp_config.json",
            ".env",
            ".env.local",
        ):
            with self.subTest(dangerous=dangerous):
                self.setUp()
                target = self.repo / dangerous
                if dangerous.endswith(".json") or dangerous.startswith(".env"):
                    target.write_text("KEY=1\n", encoding="utf-8")
                else:
                    target.mkdir()
                    (target / "config.json").write_text("{}\n", encoding="utf-8")
                self._git(self.repo, "add", "--", dangerous)
                self._git(self.repo, "commit", "-m", f"add {dangerous}")
                self._begin(mode="code")
                child = self._add("api", "agy")
                term = self.terms[child]
                term["status"]["state"] = "blocked"
                self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
                self._tick()
                self.assertEqual(self.enter_calls, [], f"{dangerous} must block auto-trust")

        # .env.example is explicitly allowed and must not block auto-trust.
        self.setUp()
        (self.repo / ".env.example").write_text("EXAMPLE=1\n", encoding="utf-8")
        self._git(self.repo, "add", "--", ".env.example")
        self._git(self.repo, "commit", "-m", "add env example")
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [child])

        # Wrong foreground cwd
        self.setUp()
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["foreground"]["cwd"] = str(self.other)
        term["status"]["state"] = "blocked"
        self.screens[child] = {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])}
        self._tick()
        self.assertEqual(self.enter_calls, [])

    # --- Login, unknown, incomplete screen, changing screen, serialization preservation, read cap ---

    def test_login_and_unknown_preserve_reason_in_snapshot_and_cap_reads(self):
        self._begin(mode="code")
        c_login = self._add("api", "agy")
        t_login = self.terms[c_login]
        t_login["status"]["state"] = "blocked"
        self.screens[c_login] = {"how": "screen", "complete": True, "text": "Please log in to continue"}

        c_other = self._add("ui", "agy")
        t_other = self.terms[c_other]
        t_other["status"]["state"] = "blocked"
        self.screens[c_other] = {"how": "screen", "complete": True, "text": "Allow running shell command?"}

        base_now = time.time()
        with patch("startup_trust.time.time", return_value=base_now):
            self._tick()

        self.assertEqual(self.enter_calls, [])
        snap = self._call("snapshot")
        by_name = {m["name"]: m for m in snap["members"]}
        self.assertEqual(by_name["api"]["delivery_error"], startup_trust.REASON_LOGIN)
        self.assertEqual(by_name["ui"]["delivery_error"], startup_trust.REASON_OTHER)

        # Login is terminal (1 read only); unknown is capped at MAX_SCREEN_READS even over time.
        for step in range(1, 6):
            with patch("startup_trust.time.time", return_value=base_now + step * 5):
                self._tick()
        self.assertEqual(self.screen_reads.count(c_login), 1)
        self.assertEqual(self.screen_reads.count(c_other), startup_trust.MAX_SCREEN_READS)

    def test_screen_change_between_double_checks_blocks_enter(self):
        self._begin(mode="code")
        child = self._add("api", "agy")
        term = self.terms[child]
        term["status"]["state"] = "blocked"
        reads = [
            {"how": "screen", "complete": True, "text": _agy_folder_screen(term["cwd"])},
            {"how": "screen", "complete": True, "text": "Please log in to continue"},
        ]

        def flip(_addr):
            return reads.pop(0) if reads else {"how": "screen", "complete": True, "text": "changed"}

        self.read_side_effect = flip
        self._tick()
        self.assertEqual(self.enter_calls, [])
        self.assertEqual(self._call("snapshot")["members"][1]["delivery_error"], startup_trust.REASON_OTHER)

    def test_incomplete_or_non_screen_read_never_confirms(self):
        for payload in (
            {"how": "screen", "complete": False, "text": "x"},
            {"how": "history", "complete": True, "text": "x"},
        ):
            with self.subTest(payload=payload):
                self.setUp()
                self._begin(mode="code")
                child = self._add("api", "agy")
                term = self.terms[child]
                term["status"]["state"] = "blocked"
                self.screens[child] = {**payload, "text": _agy_folder_screen(term["cwd"])}
                self._tick()
                self.assertEqual(self.enter_calls, [])


if __name__ == "__main__":
    unittest.main()
