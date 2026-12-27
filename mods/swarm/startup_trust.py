"""Strict, one-shot startup folder-trust confirmation for managed code worktrees."""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import time

from board import approval_reason
import gitflow
import journal
import members
from registry import Refused, Registry, local_path, same_location
import terminals as core

REASON_FOLDER = "启动待授权 · 目录信任，请人工核对工作区"
REASON_LOGIN = "启动待授权 · 登录，请人工完成登录"
REASON_OTHER = "启动待授权 · 其他，请人工核对终端提示"

MAX_SCREEN_READS = 3
MIN_RECHECK_INTERVAL = 2.0
MAX_SCAN_ENTRIES = 10000
MAX_STARTUP_AGE_SECONDS = 180.0

DANGEROUS_NAMES = frozenset({
    ".agent",
    ".agents",
    ".gemini",
    ".antigravity",
    ".codex",
    ".mcp",
    ".mcp.json",
    "mcp.json",
    "mcp_config.json",
    ".claude",
    ".claude.json",
    ".cursor",
    ".windsurf",
    ".vscode",
    ".envrc",
    ".env",
})
SAFE_ENV_NAMES = frozenset({".env.example"})

CODEX_SESSION_SCRIPT = Path(__file__).with_name("codex_session.py")


def register_launch(db, sid: str, name: str, binding: str, read_seq: int = 0, post_seq: int = 0) -> None:
    """Record a newly bound terminal launch so revive and first-launch are tracked per binding."""
    now = time.time()
    db.execute(
        """INSERT OR IGNORE INTO startup_trust
           (binding, swarm_id, member_name, init_read_seq, init_post_seq, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (binding, sid, name, int(read_seq or 0), int(post_seq or 0), now),
    )


def _classify_prompt(agent: str, text: str, expected_path: str) -> str:
    try:
        import startup_prompt
    except ImportError:
        return "unknown"
    try:
        verdict = startup_prompt.classify(agent, text, expected_path)
    except Exception:
        return "unknown"
    return verdict if verdict in ("folder", "login", "unknown") else "unknown"


def _reason_for_kind(kind: str) -> str:
    if kind == "folder":
        return REASON_FOLDER
    if kind == "login":
        return REASON_LOGIN
    return REASON_OTHER


def _is_reparse_or_link(entry) -> bool:
    try:
        if entry.is_symlink():
            return True
        st = entry.stat(follow_symlinks=False)
        return stat.S_ISLNK(st.st_mode) or bool(getattr(st, "st_file_attributes", 0) & 1024)
    except OSError:
        return True


def has_dangerous_project_config(root: Path) -> bool:
    """Return True if the worktree contains dangerous agent/IDE/MCP configs or suspicious links."""
    try:
        base = local_path(root)
        if not base.is_dir():
            return True
    except (OSError, Refused):
        return True

    stack = [(base, True)]
    seen = 0
    while stack:
        current, is_root = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    seen += 1
                    if seen > MAX_SCAN_ENTRIES:
                        return True
                    if _is_reparse_or_link(entry):
                        return True
                    lower = entry.name.lower()
                    if lower == ".git":
                        if is_root:
                            # A managed git worktree must have a regular .git gitfile.
                            try:
                                if not entry.is_file(follow_symlinks=False):
                                    return True
                            except OSError:
                                return True
                            continue
                        # Nested .git inside a subdirectory is suspicious.
                        return True
                    if lower in DANGEROUS_NAMES or (lower.startswith(".env.") and lower not in SAFE_ENV_NAMES):
                        return True
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append((Path(entry.path), False))
                    except OSError:
                        return True
        except OSError:
            return True
    return False


def _same_script(candidate: str, expected: Path) -> bool:
    try:
        cand = local_path(Path(candidate))
        exp = local_path(expected)
        if cand.exists() and exp.exists():
            return cand.samefile(exp)
        return os.path.normcase(str(cand)) == os.path.normcase(str(exp))
    except (OSError, Refused):
        return False


def _same_executable(candidate: str, expected: str) -> bool:
    if not isinstance(candidate, str) or not candidate or not isinstance(expected, str) or not expected:
        return False
    if candidate.startswith(("\\\\", "//")) or expected.startswith(("\\\\", "//")):
        return False
    cand_path = Path(candidate)
    exp_path = Path(expected)
    if not cand_path.is_absolute() or not exp_path.is_absolute():
        return False
    try:
        cand_real = os.path.realpath(str(cand_path))
        exp_real = os.path.realpath(str(exp_path))
        if os.path.normcase(cand_real) == os.path.normcase(exp_real):
            return True
        if os.path.exists(cand_real) and os.path.exists(exp_real):
            return os.path.samefile(cand_real, exp_real)
        return False
    except OSError:
        return False


def _valid_full_argv(agent: str, argv, member_argv_json: str, reg) -> bool:
    import codex_session

    if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x for x in argv):
        return False
    try:
        expected_flags = core.permission_flags(agent, "full")
        recorded_flags = json.loads(member_argv_json or "[]")
        expected_prog = core.program(agent, "full")
    except (Refused, ValueError, TypeError):
        return False
    if recorded_flags != expected_flags:
        return False

    if agent == "agy":
        if len(argv) != len(expected_prog) or len(argv) != 2:
            return False
        return _same_executable(argv[0], expected_prog[0]) and argv[1] == expected_prog[1]

    if agent == "codex":
        if not getattr(reg, "isolate_codex_sessions", False):
            return False
        try:
            expected_argv = codex_session.launcher_argv(expected_prog)
        except (Refused, OSError):
            return False
        if len(argv) != len(expected_argv) or len(argv) < 10:
            return False
        if not _same_executable(argv[0], expected_argv[0]):
            return False
        if argv[1:4] != expected_argv[1:4] or argv[5:7] != expected_argv[5:7]:
            return False
        if not _same_script(argv[4], CODEX_SESSION_SCRIPT):
            return False
        inner = argv[7:]
        expected_inner = expected_argv[7:]
        if len(inner) == 3:
            return _same_executable(inner[0], expected_inner[0]) and inner[1:] == expected_inner[1:]
        if len(inner) == 4:
            return (
                _same_executable(inner[0], expected_inner[0])
                and _same_executable(inner[1], expected_inner[1])
                and inner[2:] == expected_inner[2:]
            )
        return False

    return False


def _has_draft(term: dict) -> bool:
    for field in ("draft", "input", "pending_input"):
        val = term.get(field)
        if isinstance(val, str) and val:
            return True
        if isinstance(val, bool) and val:
            return True
    return False


def _undelivered_for_launch(db, sw, member, state_row) -> bool:
    sid, name = sw["swarm_id"], member["name"]
    if member["parked_turn"] is not None:
        return False
    init_read = int(state_row["init_read_seq"]) if state_row else 0
    init_post = int(state_row["init_post_seq"]) if state_row else 0
    if int(member["last_read_seq"] or 0) > init_read or int(member["last_post_seq"] or 0) > init_post:
        return False
    in_flight = db.execute(
        """SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
           AND state IN ('sending', 'sent', 'unconfirmed') LIMIT 1""",
        (sid, name),
    ).fetchone()
    if in_flight:
        return False
    acked_after = db.execute(
        """SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
           AND state='acked' AND seq>? LIMIT 1""",
        (sid, name, init_read),
    ).fetchone()
    return acked_after is None


def _verify_parent_and_identity(sw, member, fresh: dict) -> dict | None:
    sid, name = sw["swarm_id"], member["name"]
    addr = fresh.get("address")
    if not isinstance(addr, str) or not addr or "/" in addr:
        return None
    if fresh.get("state") != "live":
        return None
    try:
        binding = core.key(fresh)
    except Refused:
        return None
    if binding != member["terminal_address"]:
        return None
    labels = fresh.get("labels") or {}
    if labels.get("hm.swarm") != sid or labels.get("hm.member") != name:
        return None
    if core.app(fresh) != member["agent_key"]:
        return None
    if (fresh.get("status") or {}).get("state") != "blocked":
        return None
    if fresh.get("turn") != 0:
        return None
    parent_addr = fresh.get("parent")
    if not isinstance(parent_addr, str) or not parent_addr or "/" in parent_addr:
        return None
    try:
        parent = core.hc("get", parent_addr)
        if parent.get("state") != "live" or parent.get("parent"):
            return None
        if core.key(parent) != sw["coordinator_address"] or core.key(parent) == binding:
            return None
    except Refused:
        return None
    return parent


def _within_startup_window(fresh: dict, now: float) -> bool:
    created_ms = fresh.get("created_ms")
    if isinstance(created_ms, bool) or not isinstance(created_ms, (int, float)) or created_ms <= 0:
        return False
    age_seconds = now - (float(created_ms) / 1000.0)
    return 0.0 <= age_seconds <= MAX_STARTUP_AGE_SECONDS


def _verify_auto_terminal(sw, member, fresh: dict, expected_path: Path, reg, now: float) -> bool:
    sid, name = sw["swarm_id"], member["name"]
    if not _within_startup_window(fresh, now):
        return False
    labels = fresh.get("labels") or {}
    if labels.get("hm.protocol") != "4":
        return False
    if fresh.get("name") != f"{sid}-{name}"[:32]:
        return False
    if fresh.get("die_with_parent") is not True or fresh.get("keep"):
        return False
    if fresh.get("screen") != "exact":
        return False
    if _has_draft(fresh):
        return False
    pid = fresh.get("pid")
    if type(pid) is not int or pid <= 0:
        return False
    fg = fresh.get("foreground") or {}
    if fg.get("pid") != pid:
        return False
    if not _valid_full_argv(member["agent_key"], fresh.get("argv"), member["argv_json"], reg):
        return False
    try:
        if not same_location(fresh.get("cwd") or "", expected_path):
            return False
        if fg.get("cwd") and not same_location(fg["cwd"], expected_path):
            return False
    except (Refused, OSError):
        return False
    return True


def _verify_managed_worktree(db, sw, ws, member, seat) -> Path | None:
    from swarm import storage

    if sw["mode"] != "code" or ws.access != "worktree":
        return None
    sid, name = sw["swarm_id"], member["name"]
    ns = members.namespace(db, sid)
    target = "candidate" if member["role"] == "verifier" else name
    expected_branch = f"swarm/{ns}/{target}"
    if member["branch"] != expected_branch:
        return None
    try:
        expected = local_path(Path(gitflow.validate(str(ws.root), storage(), ns, target)))
        if not gitflow.is_clean(str(expected)):
            return None
        head = gitflow.git(str(expected), "rev-parse", "--verify", "HEAD")
        if member["role"] == "verifier":
            candidate = sw["candidate_sha"]
            if not candidate or head != gitflow.commit(candidate):
                return None
            if not gitflow.check_candidate(str(ws.root), storage(), ns, candidate):
                return None
        else:
            expected_head = (seat or {}).get("source") or journal.run(db, sid)["seed"] or sw["base_sha"]
            if not expected_head or head != gitflow.commit(expected_head):
                return None
            if gitflow.git(str(ws.root), "rev-parse", "--verify", "HEAD") != gitflow.commit(sw["base_sha"]):
                return None
            gitflow.git(str(ws.root), "merge-base", "--is-ancestor", sw["base_sha"], head)
    except (gitflow.GitError, Refused, OSError):
        return None
    if has_dangerous_project_config(expected):
        return None
    return expected


def _read_exact_screen(address: str) -> str | None:
    try:
        payload = core.read_screen(address)
    except Refused:
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get("how") != "screen" or payload.get("complete") is not True:
        return None
    text = payload.get("text")
    return text if isinstance(text, str) else None


def _ensure_state_row(db, sw, member):
    binding = member["terminal_address"]
    row = db.execute("SELECT * FROM startup_trust WHERE binding=?", (binding,)).fetchone()
    if row is None:
        now = time.time()
        db.execute(
            """INSERT OR IGNORE INTO startup_trust
               (binding, swarm_id, member_name, init_read_seq, init_post_seq, updated_at)
               VALUES (?, ?, ?, 0, 0, ?)""",
            (binding, sw["swarm_id"], member["name"], now),
        )
        db.commit()
        row = db.execute("SELECT * FROM startup_trust WHERE binding=?", (binding,)).fetchone()
    return row


def _record_manual(db, binding: str, reason: str, *, terminal: bool, checks: int, now: float) -> str:
    outcome = "manual" if terminal else ""
    db.execute(
        """UPDATE startup_trust
           SET outcome=?, reason=?, checks=?, last_checked_at=?, updated_at=?
           WHERE binding=? AND attempted=0""",
        (outcome, reason, checks, now, now, binding),
    )
    db.commit()
    return reason


def _can_auto_confirm_policy(reg, sw, member) -> bool:
    if not getattr(reg, "auto_trust_worktrees", False):
        return False
    if reg.cli_permissions != "full":
        return False
    if sw["status"] != "active" or sw["mode"] != "code":
        return False
    if member["role"] not in ("worker", "verifier"):
        return False
    if member["agent_key"] == "codex" and not getattr(reg, "isolate_codex_sessions", False):
        return False
    return member["agent_key"] in ("agy", "codex")


def _expected_path_for_classification(db, sw, ws, member) -> Path | None:
    from swarm import storage

    if sw["mode"] == "research":
        return ws.root
    ns = members.namespace(db, sw["swarm_id"])
    target = "candidate" if member["role"] == "verifier" else member["name"]
    try:
        return local_path(Path(gitflow.validate(str(ws.root), storage(), ns, target)))
    except (gitflow.GitError, Refused, OSError):
        return None


def _snapshot_fingerprint(fresh: dict) -> tuple:
    labels = fresh.get("labels") or {}
    fg = fresh.get("foreground") or {}
    status = fresh.get("status") or {}
    return (
        fresh.get("address"),
        fresh.get("created_ms"),
        fresh.get("state"),
        fresh.get("parent"),
        fresh.get("name"),
        fresh.get("pid"),
        fg.get("pid"),
        fg.get("cwd"),
        fresh.get("cwd"),
        fresh.get("turn"),
        fresh.get("screen"),
        status.get("state"),
        status.get("app"),
        labels.get("hm.protocol"),
        labels.get("hm.swarm"),
        labels.get("hm.member"),
        tuple(fresh.get("argv") or ()),
    )


def handle_blocked(db, sw, member, term, reg) -> str:
    """Inspect a blocked startup terminal; confirm once if all strict checks pass, else return manual reason."""
    if member["role"] not in ("worker", "verifier") or member["agent_key"] not in ("agy", "codex"):
        return approval_reason(db, member)
    if member["lifecycle"] != "active" or not member["terminal_address"] or not term:
        return approval_reason(db, member)

    state_row = _ensure_state_row(db, sw, member)
    if not _undelivered_for_launch(db, sw, member, state_row):
        return approval_reason(db, member)

    binding = member["terminal_address"]
    # Already attempted once for this launch: never re-read or re-send enter.
    if state_row["attempted"]:
        return state_row["reason"] or REASON_FOLDER
    # Terminal manual classification already decided, or read budget exhausted.
    if state_row["outcome"] == "manual" or int(state_row["checks"] or 0) >= MAX_SCREEN_READS:
        return state_row["reason"] or REASON_OTHER

    now = time.time()
    last_checked = float(state_row["last_checked_at"] or 0)
    if last_checked and (now - last_checked) < MIN_RECHECK_INTERVAL:
        return state_row["reason"] or approval_reason(db, member)

    addr = term.get("address")
    if not isinstance(addr, str) or not addr or "/" in addr:
        return approval_reason(db, member)
    try:
        fresh = core.hc("get", addr)
    except Refused:
        return approval_reason(db, member)

    if _verify_parent_and_identity(sw, member, fresh) is None:
        return _record_manual(
            db, binding, REASON_OTHER, terminal=True, checks=int(state_row["checks"] or 0) + 1, now=now
        )

    # Only read screen when Herdr Core reports exact screen support.
    if fresh.get("screen") != "exact":
        return approval_reason(db, member)

    try:
        ws = reg.resolve(sw["workspace_id"], sw["mode"], sw["fingerprint"])
    except (Refused, OSError):
        return _record_manual(
            db, binding, REASON_OTHER, terminal=True, checks=int(state_row["checks"] or 0) + 1, now=now
        )

    expected_for_classify = _expected_path_for_classification(db, sw, ws, member)
    checks = int(state_row["checks"] or 0) + 1
    screen_text = _read_exact_screen(addr)
    if screen_text is None:
        return _record_manual(db, binding, REASON_OTHER, terminal=False, checks=checks, now=now)

    expected_str = str(expected_for_classify) if expected_for_classify is not None else ""
    kind = _classify_prompt(member["agent_key"], screen_text, expected_str)
    if kind == "login":
        return _record_manual(db, binding, REASON_LOGIN, terminal=True, checks=checks, now=now)
    if kind != "folder":
        return _record_manual(db, binding, REASON_OTHER, terminal=False, checks=checks, now=now)

    # Prompt is a verified folder trust prompt. Check every policy and safety gate.
    if not _can_auto_confirm_policy(reg, sw, member):
        return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now)

    seat = journal.assignment(db, sw["swarm_id"], member["name"])
    try:
        members.valid(reg, member, seat)
    except Refused:
        return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now)

    worktree = _verify_managed_worktree(db, sw, ws, member, seat)
    if worktree is None or not _verify_auto_terminal(sw, member, fresh, worktree, reg, now):
        return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now)

    # Re-verify everything (registry, terminal, exact identical screen, worktree) right before sending Enter.
    now2 = time.time()
    try:
        fresh_reg = Registry()
        if not _can_auto_confirm_policy(fresh_reg, sw, member):
            return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now2)
        fresh_ws = fresh_reg.resolve(sw["workspace_id"], sw["mode"], sw["fingerprint"])
        members.valid(fresh_reg, member, seat)
        fresh2 = core.hc("get", addr)
    except (Refused, OSError):
        return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now2)

    if _verify_parent_and_identity(sw, member, fresh2) is None:
        return _record_manual(db, binding, REASON_OTHER, terminal=True, checks=checks, now=now2)
    if _snapshot_fingerprint(fresh2) != _snapshot_fingerprint(fresh):
        return _record_manual(db, binding, REASON_OTHER, terminal=True, checks=checks, now=now2)

    worktree2 = _verify_managed_worktree(db, sw, fresh_ws, member, seat)
    if worktree2 is None or not _verify_auto_terminal(sw, member, fresh2, worktree2, fresh_reg, now2):
        return _record_manual(db, binding, REASON_FOLDER, terminal=True, checks=checks, now=now2)

    screen_text2 = _read_exact_screen(addr)
    if screen_text2 != screen_text or _classify_prompt(member["agent_key"], screen_text2, str(worktree2)) != "folder":
        return _record_manual(db, binding, REASON_OTHER, terminal=True, checks=checks, now=now2)

    # Atomically persist the one-shot attempt BEFORE sending the key.
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    claimed = db.execute(
        """UPDATE startup_trust
           SET attempted=1, outcome='sending', reason=?, checks=?, last_checked_at=?, updated_at=?
           WHERE binding=? AND attempted=0
             AND EXISTS(SELECT 1 FROM swarms WHERE swarm_id=? AND status='active' AND mode='code')
             AND EXISTS(SELECT 1 FROM members WHERE swarm_id=? AND name=? AND lifecycle='active'
                        AND terminal_address=? AND parked_turn IS NULL)
             AND NOT EXISTS(SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                            AND state IN ('sending', 'sent', 'unconfirmed'))""",
        (
            REASON_FOLDER,
            checks,
            now2,
            now2,
            binding,
            sw["swarm_id"],
            sw["swarm_id"],
            member["name"],
            binding,
            sw["swarm_id"],
            member["name"],
        ),
    ).rowcount
    db.commit()
    if not claimed:
        return REASON_FOLDER

    try:
        core.send_enter(addr)
        outcome = "confirmed"
    except Refused:
        outcome = "unconfirmed"

    now3 = time.time()
    db.execute(
        "UPDATE startup_trust SET outcome=?, updated_at=? WHERE binding=?",
        (outcome, now3, binding),
    )
    if outcome == "confirmed":
        journal.event(db, sw["swarm_id"], "startup_trust", member["name"], f"{member['agent_key']} · 自动确认目录信任")
        db.commit()
        fresh_reg.audit(sw["swarm_id"], member["name"], "已核对受管工作树与启动提示，自动确认一次目录信任，等待首条消息投递。")
        return ""

    journal.event(db, sw["swarm_id"], "startup_trust", member["name"], f"{member['agent_key']} · 自动确认未核实，转人工处理")
    db.commit()
    return REASON_FOLDER
