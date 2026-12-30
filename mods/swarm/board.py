#!/usr/bin/env python3
"""Herdr Swarm core engine: multi-agent message board, heterogeneous CLI spawner, worktrees, and @mention wakeup."""
from __future__ import annotations

from contextlib import closing, contextmanager
import json
import journal
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import time
from registry import Refused as SwarmError, data_home, installation, local_path, require
from typing import Any

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")
MENTION_RE = re.compile(r"(?<![A-Za-z0-9._%+-])@([a-z0-9][a-z0-9_-]{0,23})(?![A-Za-z0-9_-])")
RESERVED_NAMES = {"all", "user", "system", "candidate", "dispatcher"}

def database_path() -> Path:
    base = data_home()
    path = local_path(base / "swarm.sqlite3")
    if path.exists() or "hub" not in installation() or not base.is_dir():
        return path
    # Older managed installs used a different database basename.
    # Reuse it in place, including WAL files. Never select an unrelated database.
    matches = []
    for candidate in base.glob("*.sqlite3"):
        candidate = local_path(candidate)
        if not candidate.is_file():
            continue
        with closing(sqlite3.connect(candidate.as_uri() + "?mode=ro", uri=True)) as db:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if {"swarms", "members", "posts", "deliveries"} <= tables:
                matches.append(candidate)
    require(len(matches) <= 1, "发现多个旧看板数据库，请核对数据目录")
    return matches[0] if matches else path


def atomic_write_private(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=".swarm-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def touch_pulse(swarm_id: str = "") -> None:
    try:
        pulse = data_home() / "events" / "pulse.json"
        atomic_write_private(pulse, json.dumps({"swarm_id": swarm_id, "at": time.time()}))
    except OSError:
        pass


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS swarms (
    swarm_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    workspace_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    mode TEXT NOT NULL,
    base_sha TEXT NOT NULL DEFAULT '',
    candidate_sha TEXT NOT NULL DEFAULT '',
    review_status TEXT NOT NULL DEFAULT 'pending',
    rounds INTEGER DEFAULT 0,
    reason TEXT DEFAULT '',
    dispatcher TEXT DEFAULT '',
    root_cwd TEXT NOT NULL DEFAULT '',
    repo_main TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    coordinator_address TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
    swarm_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'worker',
    agent_key TEXT NOT NULL,
    agent_label TEXT NOT NULL,
    icon TEXT,
    tint INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL DEFAULT '',
    argv_json TEXT NOT NULL DEFAULT '[]',
    terminal_address TEXT,
    parent_address TEXT,
    workspace_mode TEXT NOT NULL DEFAULT 'inherit',
    thread_id TEXT NOT NULL DEFAULT '',
    submitted TEXT NOT NULL DEFAULT '',
    parked_turn INTEGER,
    cwd TEXT NOT NULL DEFAULT '',
    branch TEXT,
    brief TEXT NOT NULL DEFAULT '',
    lifecycle TEXT NOT NULL DEFAULT 'active',
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    last_post_seq INTEGER NOT NULL DEFAULT 0,
    last_post_at REAL,
    last_summary TEXT NOT NULL DEFAULT '',
    last_delivery_seq INTEGER NOT NULL DEFAULT 0,
    last_delivery_at REAL NOT NULL DEFAULT 0,
    delivery_error TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    killed_at REAL,
    PRIMARY KEY (swarm_id, name),
    FOREIGN KEY (swarm_id) REFERENCES swarms(swarm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS posts (
    swarm_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    sender TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'post',
    recipients_json TEXT NOT NULL DEFAULT '[]',
    body TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (swarm_id, seq),
    FOREIGN KEY (swarm_id) REFERENCES swarms(swarm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS threads (
    swarm_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    PRIMARY KEY (swarm_id, thread_id),
    FOREIGN KEY (swarm_id) REFERENCES swarms(swarm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tasks (
    swarm_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    thread_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    member_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'in_progress',
    completed_seq INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL,
    PRIMARY KEY (swarm_id, task_id),
    FOREIGN KEY (swarm_id) REFERENCES swarms(swarm_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS deliveries (
    swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, recipient TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', changed REAL NOT NULL,
    PRIMARY KEY (swarm_id, seq, recipient),
    FOREIGN KEY (swarm_id, seq) REFERENCES posts(swarm_id, seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_parent ON swarms(coordinator_address)
    WHERE status IN ('active','paused');
CREATE INDEX IF NOT EXISTS idx_swarms_space ON swarms(space_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_members_terminal ON members(terminal_address);
CREATE TABLE IF NOT EXISTS member_turns(
    binding TEXT PRIMARY KEY, turn INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatches (
    sid TEXT PRIMARY KEY REFERENCES swarms(swarm_id),
    request_key TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_steps (
    sid TEXT NOT NULL REFERENCES dispatches(sid), attempt INTEGER NOT NULL,
    seq INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(sid, seq)
);
CREATE TABLE IF NOT EXISTS startup_trust (
    binding TEXT PRIMARY KEY,
    swarm_id TEXT NOT NULL,
    member_name TEXT NOT NULL,
    init_read_seq INTEGER NOT NULL DEFAULT 0,
    init_post_seq INTEGER NOT NULL DEFAULT 0,
    attempted INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    checks INTEGER NOT NULL DEFAULT 0,
    last_checked_at REAL NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL DEFAULT 0
);
"""

def workflow(conn, sid):
    # A read-only preview may be the first use of a database created before 0.5.
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dispatches'").fetchone():
        if conn.execute("SELECT 1 FROM dispatches WHERE sid=?", (sid,)).fetchone():
            return "dispatch"
    return "team"


@contextmanager
def connect_db(read=False):
    path = database_path()
    if read:
        conn = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=8)
        conn.execute("PRAGMA query_only=ON")
        conn.execute("BEGIN")
    else:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        conn = sqlite3.connect(path, timeout=8)
    try:
        conn.row_factory = sqlite3.Row
        if not read:
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA_SQL)
            journal.migrate(conn, path)
        yield conn
        if not read:
            changed = conn.total_changes
            conn.commit()
            if changed:
                touch_pulse()
    finally:
        conn.close()


def note(text: str) -> str:
    text = text.strip()
    require(0 < len(text) <= 5000 and not re.search(
        r"(?i)(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|/(?:users|home|root|private|mnt|tmp|var)/|"
        r"(?:\d{1,3}\.){3}\d{1,3}|[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|bearer\s+|PRIVATE KEY|"
        r"(?:api[_-]?key|password|token|secret)[\x22']?\s*[:=]|"
        r"\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10}|\x1b)", text),
        "内容为空、过长或可能包含本机信息，请先脱敏")
    return text


def normalize_hc_status(item: dict[str, Any] | None) -> tuple[str, str | None, str | None]:
    """Return (terminal_state, status_word, agent_app)."""
    if not item:
        return "missing", None, None
    t_state = str(item.get("state") or "missing")
    raw_status = item.get("status")
    app_name = item.get("agent")
    if isinstance(raw_status, dict):
        status_word = raw_status.get("state")
        app_name = raw_status.get("app") or app_name
    elif isinstance(raw_status, str):
        status_word = raw_status
    else:
        status_word = None
    return t_state, status_word, app_name


def compute_member_display_state(row: sqlite3.Row | dict[str, Any], live_item: dict[str, Any] | None) -> str:
    lifecycle = row["lifecycle"]
    if lifecycle == "killed":
        return "killed"
    if row["agent_key"] == "human":
        return "waiting"
    if not row["terminal_address"]:
        return "stopped" if lifecycle == "stopped" else "waiting"
    t_state, status_word, _ = normalize_hc_status(live_item)
    if t_state != "live":
        return "stopped"
    if status_word in ("blocked", "error"):
        return "blocked"
    if status_word == "working":
        return "working"
    if row["delivery_error"]:
        return "blocked"
    return "waiting" if status_word in ("done", "idle") else "unknown"


def approval_reason(conn, member):
    # A CLI may already be waiting on its first board write before the ACK is visible.
    existing = member["delivery_error"] or ""
    started = member["role"] == "coordinator" or member["last_read_seq"] or member["last_post_seq"]
    if not started:
        started = conn.execute("""SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                                  AND state!='queued' LIMIT 1""",
                               (member["swarm_id"],member["name"])).fetchone()
    if started:
        if member["role"] != "coordinator" and member["terminal_address"] and conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='startup_trust'"
        ).fetchone():
            row = conn.execute(
                "SELECT init_read_seq, init_post_seq, reason FROM startup_trust WHERE binding=?",
                (member["terminal_address"],),
            ).fetchone()
            if (
                row
                and member["last_read_seq"] <= row["init_read_seq"]
                and member["last_post_seq"] <= row["init_post_seq"]
            ):
                in_flight = conn.execute(
                    """SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                       AND state IN ('sending','sent','unconfirmed') LIMIT 1""",
                    (member["swarm_id"], member["name"]),
                ).fetchone()
                if not in_flight:
                    reason = existing if existing.startswith("启动待授权 · ") else (row["reason"] or "")
                    if reason.startswith("启动待授权 · "):
                        return reason
                    return "启动待授权，请人工核对工作区或登录"
        return "运行中待确认，请人工核对命令与范围"
    if existing.startswith("启动待授权 · "):
        return existing
    return "启动待授权，请人工核对工作区或登录"


def validate_member_name(name: str, allow_coordinator: bool = False) -> str:
    cleaned = (name or "").strip().lower().lstrip("@")
    if not NAME_RE.match(cleaned):
        raise SwarmError(
            "成员名称无效，请使用 1-24 位小写字母、数字、- 或 _，以字母或数字开头。",
            "invalid_name",
        )
    if cleaned in RESERVED_NAMES:
        raise SwarmError(f"成员名称 '{cleaned}' 为系统保留字。", "reserved_name")
    if not allow_coordinator and (cleaned == "coordinator" or cleaned.startswith("coordinator-")):
        raise SwarmError("普通成员不能命名为 coordinator。", "reserved_name")
    return cleaned


def summarize_line(text: str, limit: int = 110) -> str:
    collapsed = " ".join((text or "").strip().split())
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: limit - 1].rstrip() + "…"


def parse_mentions(body: str, roster_names: list[str], explicit_to: list[str] | None = None) -> list[str]:
    found: list[str] = []
    candidates = [t.strip().lower().lstrip("@") for t in (explicit_to or []) if t.strip()]
    candidates.extend(m.group(1).lower() for m in MENTION_RE.finditer(body or ""))
    roster_set = set(roster_names)
    for token in candidates:
        if token == "all":
            if "all" not in found:
                found.append("all")
            continue
        if token in roster_set:
            if token not in found:
                found.append(token)
            continue
        # Support group prefix mentions like @fix matching fix-1..fix-4 (AGY behavior)
        prefix = token + "-"
        matched_group = [r for r in roster_names if r.startswith(prefix) and r[len(prefix) :].isdigit()]
        for member in matched_group:
            if member not in found:
                found.append(member)
    return found


def expand_recipients(mentions: list[str], roster_names: list[str], sender: str) -> list[str]:
    if "all" in mentions:
        return [name for name in roster_names if name != sender]
    return [name for name in mentions if name in roster_names and name != sender]



def insert_post(
    conn: sqlite3.Connection,
    swarm_id: str,
    sender: str,
    body: str,
    kind: str = "post",
    explicit_to: list[str] | None = None,
    *,
    notify: bool = True,
) -> dict[str, Any]:
    text = note(body)
    if not text:
        raise SwarmError("看板消息内容不能为空。", "empty_body")
    if not conn.in_transaction:
        # Take the write lock before reading MAX(seq) so concurrent posters can never pick the same number
        conn.execute("BEGIN IMMEDIATE")
    roster_rows = conn.execute(
        "SELECT name FROM members WHERE swarm_id = ? AND lifecycle != 'killed' ORDER BY created_at ASC",
        (swarm_id,),
    ).fetchall()
    roster_names = [r["name"] for r in roster_rows]
    mentions = parse_mentions(text, roster_names, explicit_to) if notify else []
    # Freeze recipients at publish time. A late joiner must not receive an earlier @all.
    mentions = expand_recipients(mentions, roster_names, sender)
    next_seq = int(
        conn.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM posts WHERE swarm_id = ?", (swarm_id,)).fetchone()[0]
    )
    now = time.time()
    conn.execute(
        """
        INSERT INTO posts (swarm_id, seq, sender, kind, recipients_json, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (swarm_id, next_seq, sender, kind, json.dumps(mentions, ensure_ascii=False), text, now),
    )
    conn.execute("UPDATE swarms SET updated_at = ? WHERE swarm_id = ?", (now, swarm_id))
    conn.execute(
        """
        UPDATE members
           SET last_post_seq = ?,
               last_post_at = ?,
               last_summary = ?
         WHERE swarm_id = ? AND name = ?
        """,
        (next_seq, now, summarize_line(text), swarm_id, sender),
    )
    journal.event(conn,swarm_id,kind,sender,text)
    conn.executemany("INSERT INTO deliveries(swarm_id,seq,recipient,changed) VALUES(?,?,?,?)",
                     [(swarm_id, next_seq, name, now) for name in mentions])
    return {
        "swarm_id": swarm_id,
        "seq": next_seq,
        "sender": sender,
        "kind": kind,
        "recipients": mentions,
        "body": text,
        "created_at": now,
    }



def build_threads_and_tasks(
    conn: sqlite3.Connection,
    swarm: sqlite3.Row,
    members_out: list[dict[str, Any]],
    posts_out: list[dict[str, Any]],
    max_seq: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, int]]:
    swarm_id = swarm["swarm_id"]
    thread_rows = conn.execute(
        "SELECT * FROM threads WHERE swarm_id = ? ORDER BY sort_order ASC, created_at ASC",
        (swarm_id,),
    ).fetchall()
    task_rows = conn.execute(
        "SELECT * FROM tasks WHERE swarm_id = ? AND status!='archived' ORDER BY sort_order ASC, updated_at ASC",
        (swarm_id,),
    ).fetchall()

    member_by_name = {m["name"]: m for m in members_out}
    # Map explicit threads first
    threads_map: dict[str, dict[str, Any]] = {}
    for tr in thread_rows:
        tid = tr["thread_id"]
        threads_map[tid] = {
            "id": tid,
            "title": tr["title"],
            "description": tr["description"] or "",
            "members": [],
            "tasks": [],
            "explicit": True,
        }

    def infer_member_completion(m):
        if m.get("submitted") and swarm["review_status"] == "awaiting_controller":
            return "awaiting_controller", 0
        if m.get("submitted") or (m["role"] == "verifier" and swarm["review_status"] == "passed"):
            return "done", m.get("last_post_seq", 0)
        if m["state"] in ("blocked", "stopped", "unknown"):
            return "blocked", 0
        return ("in_progress" if m["state"] == "working" else "pending"), 0

    tasks_out: list[dict[str, Any]] = []
    covered_members: set[str] = set()

    for tk in task_rows:
        m_name = tk["member_name"]
        if m_name:
            covered_members.add(m_name)
        st = tk["status"]
        c_seq = int(tk["completed_seq"] or 0)
        if st != "done" and m_name and m_name in member_by_name:
            inf_st, inf_seq = infer_member_completion(member_by_name[m_name])
            if inf_st == "done":
                st, c_seq = "done", inf_seq
            elif st == "pending":
                st = inf_st
        elif st == "done" and not c_seq:
            c_seq = max_seq or 1
        tasks_out.append({
            "id": tk["task_id"],
            "thread_id": tk["thread_id"] or "",
            "title": tk["title"],
            "member": m_name,
            "status": st,
            "completed_seq": c_seq,
        })

    # Synthesize tasks for non-coordinator members without explicit task rows
    non_coord = [m for m in members_out if m["role"] != "coordinator" and m["role"] != "monitor"]
    for m in non_coord:
        if m["name"] in covered_members:
            continue
        st, c_seq = infer_member_completion(m)
        clean_brief = re.sub(r"^@[a-z0-9_-]+\s+", "", (m["brief"] or "").strip(), flags=re.IGNORECASE)
        tasks_out.append({
            "id": f"auto-{m['name']}",
            "thread_id": m.get("thread_id") or "",
            "title": summarize_line(clean_brief, 78) or f"@{m['name']} ({m['agent_label']})",
            "member": m["name"],
            "status": st,
            "completed_seq": c_seq,
        })

    # Assign tasks & members into threads (explicit threads -> verifier gate -> named slices / Other)
    unassigned_workers = [m for m in non_coord if not (m.get("thread_id") and m.get("thread_id") in threads_map)]
    verifiers = [m for m in unassigned_workers if m["role"] == "verifier"]
    regular_workers = [m for m in unassigned_workers if m["role"] != "verifier"]

    # Group sharded prefixes (e.g. fix-1, fix-2) or small teams (<=3 workers get crisp named threads; larger pools group into Other!)
    auto_member_thread: dict[str, str] = {}
    if len(regular_workers) <= 3:
        for w in regular_workers:
            tid = f"worker-{w['name']}"
            clean_brief = re.sub(r"^@[a-z0-9_-]+\s+", "", (w["brief"] or "").strip(), flags=re.IGNORECASE)
            first_clause = re.split(r"[。.\n；;]", clean_brief)[0].strip()
            pretty_name = f"{w['name'].replace('-', ' ').replace('_', ' ').title()} ({w['agent_label']})"
            if not first_clause or len(first_clause) > 34 or re.match(r"^(请|只读|查看|Read|Inspect)", first_clause, re.I):
                title_txt = pretty_name
            else:
                title_txt = summarize_line(first_clause, 34)
            threads_map[tid] = {
                "id": tid,
                "title": title_txt,
                "description": summarize_line(clean_brief, 110),
                "members": [],
                "tasks": [],
                "explicit": False,
            }
            auto_member_thread[w["name"]] = tid
    elif regular_workers:
        # Group numbered shards by prefix if >=2 share prefix, rest into Other
        prefix_groups: dict[str, list[dict[str, Any]]] = {}
        for w in regular_workers:
            m_sh = re.match(r"^([a-z0-9_]+)-\d+$", w["name"])
            if m_sh:
                prefix_groups.setdefault(m_sh.group(1), []).append(w)
        for prefix, grp in prefix_groups.items():
            if len(grp) >= 2 and len(threads_map) < 4:
                tid = f"pool-{prefix}"
                clean_brief = re.sub(r"^@[a-z0-9_-]+\s+", "", (grp[0]["brief"] or "").strip(), flags=re.IGNORECASE)
                threads_map[tid] = {
                    "id": tid,
                    "title": f"{prefix.replace('-', ' ').title()} workstream",
                    "description": summarize_line(clean_brief, 110),
                    "members": [],
                    "tasks": [],
                    "explicit": False,
                }
                for w in grp:
                    auto_member_thread[w["name"]] = tid

    if verifiers:
        tid = "verification-gate"
        v_brief = re.sub(r"^@[a-z0-9_-]+\s+", "", (verifiers[0]["brief"] or "").strip(), flags=re.IGNORECASE)
        if tid not in threads_map:
            threads_map[tid] = {
                "id": tid,
                "title": "独立验收",
                "description": summarize_line(v_brief, 110) or "Cross-check worker diffs, run test suite, and sign off.",
                "members": [],
                "tasks": [],
                "explicit": False,
            }
        for v in verifiers:
            auto_member_thread[v["name"]] = tid

    other_tasks: list[dict[str, Any]] = []
    for m in non_coord:
        tid = m.get("thread_id") if m.get("thread_id") in threads_map else auto_member_thread.get(m["name"], "")
        m["thread_id"] = tid or "other"
        if tid and tid in threads_map:
            threads_map[tid]["members"].append(m["name"])

    for tk in tasks_out:
        tid = tk["thread_id"]
        if not tid or tid not in threads_map:
            m_obj = member_by_name.get(tk["member"])
            tid = m_obj.get("thread_id", "") if m_obj else ""
        if tid and tid in threads_map:
            tk["thread_id"] = tid
            threads_map[tid]["tasks"].append(tk)
        else:
            tk["thread_id"] = "other"
            other_tasks.append(tk)

    if other_tasks or any(m.get("thread_id") == "other" for m in non_coord):
        other_members = [m["name"] for m in non_coord if m.get("thread_id") == "other"]
        threads_map["other"] = {
            "id": "other",
            "title": "Other",
            "description": f"{len(other_members)} heterogeneous worker(s) collaborating on the shared board.",
            "members": other_members,
            "tasks": other_tasks,
            "explicit": False,
        }

    threads_out: list[dict[str, Any]] = []
    for tid, td in threads_map.items():
        t_list = td["tasks"]
        total_n = len(t_list)
        done_n = sum(1 for x in t_list if x["status"] == "done")
        blocked_n = sum(1 for x in t_list if x["status"] == "blocked")
        active_n = sum(1 for x in t_list if x["status"] == "in_progress")
        if total_n > 0 and done_n == total_n:
            t_status = "done"
        elif blocked_n > 0:
            t_status = "blocked"
        elif any(x["status"] == "awaiting_controller" for x in t_list):
            t_status = "awaiting_controller"
        elif active_n > 0:
            t_status = "active"
        else:
            t_status = "pending"
        threads_out.append({
            "id": tid,
            "title": td["title"],
            "description": td["description"],
            "members": td["members"],
            "tasks": t_list,
            "done_count": done_n,
            "total_count": total_n,
            "status": t_status,
        })

    task_summary = {
        "done": sum(1 for x in tasks_out if x["status"] == "done"),
        "total": len(tasks_out),
    }
    return threads_out, tasks_out, task_summary
def serialize_swarm_detail(
    conn: sqlite3.Connection,
    swarm: sqlite3.Row,
    live_map: dict[str, dict[str, Any]],
    reader: str | None = None,
    up_to_seq: int | None = None,
) -> dict[str, Any]:
    swarm_id = swarm["swarm_id"]
    member_rows = conn.execute(
        "SELECT * FROM members WHERE swarm_id = ? AND lifecycle!='killed' ORDER BY CASE WHEN role = 'coordinator' THEN 0 ELSE 1 END, created_at ASC",
        (swarm_id,),
    ).fetchall()
    post_rows = conn.execute(
        "SELECT * FROM posts WHERE swarm_id = ? ORDER BY seq ASC",
        (swarm_id,),
    ).fetchall()
    max_seq = int(post_rows[-1]["seq"]) if post_rows else 0
    roster_names = [m["name"] for m in member_rows]

    members_out: list[dict[str, Any]] = []
    counts = {"working": 0, "blocked": 0, "waiting": 0, "stopped": 0, "killed": 0}
    for m in member_rows:
        live_item = live_map.get(m["terminal_address"]) if m["terminal_address"] else None
        t_state, hc_status, hc_app = normalize_hc_status(live_item)
        state = compute_member_display_state(m, live_item)
        counts[state] = counts.get(state, 0) + 1
        unread = conn.execute("SELECT count(*) FROM deliveries WHERE swarm_id=? AND recipient=? AND state!='acked'",
                              (swarm_id, m["name"])).fetchone()[0]
        summary = m["last_summary"] or summarize_line(m["brief"])
        seat = journal.assignment(conn, swarm_id, m["name"])
        members_out.append({
            "specialty":seat.get("specialty",m["role"]), "stage":seat.get("stage",""),
            "budget_paused":bool(seat.get("paused")), "task_id":seat.get("task_id",""),
            "name": m["name"],
            "role": m["role"],
            "agent_key": m["agent_key"],
            "agentKey": m["agent_key"],
            "agent_label": m["agent_label"],
            "agentLabel": m["agent_label"],
            "icon": m["icon"],
            "tint": bool(m["tint"]),
            "model": m["model"],
            "argv": json.loads(m["argv_json"] or "[]"),
            "terminal_address": live_item.get("address") if live_item else None,
            "submitted": m["submitted"],
            "terminalId": live_item.get("address") if live_item else "",
            "parent_address": None,
            "workspace_mode": m["workspace_mode"],
            "workspaceMode": m["workspace_mode"],
            "cwd": m["cwd"],
            "branch": m["branch"] or "",
            "brief": m["brief"],
            "thread_id": m["thread_id"] if "thread_id" in m.keys() else "",
            "lifecycle": m["lifecycle"],
            "state": state,
            "terminal_state": t_state,
            "hc_status": hc_status,
            "rawStatus": hc_status or ("killed" if m["lifecycle"] == "killed" else "idle"),
            "hc_app": hc_app,
            "last_read_seq": int(m["last_read_seq"]),
            "lastReadSeq": int(m["last_read_seq"]),
            "last_post_seq": int(m["last_post_seq"]),
            "lastPostSeq": int(m["last_post_seq"]),
            "last_post_at": m["last_post_at"],
            "last_summary": summary,
            "lastSummary": summary,
            "unread_mentions": unread,
            "unreadCount": unread,
            "delivery_error": approval_reason(conn, m) if hc_status == "blocked" else m["delivery_error"],
            "created_at": m["created_at"],
            "killed_at": m["killed_at"],
        })

    posts_out: list[dict[str, Any]] = []
    edge_map: dict[tuple[str, str], dict[str, Any]] = {}
    for p in post_rows:
        recips = json.loads(p["recipients_json"] or "[]")
        expanded = expand_recipients(recips, roster_names, p["sender"])
        seq = int(p["seq"])
        posts_out.append({
            "seq": seq,
            "sender": p["sender"],
            "kind": p["kind"],
            "recipients": recips,
            "mentions": recips,
            "expanded_recipients": expanded,
            "body": p["body"],
            "created_at": p["created_at"],
            "createdAt": p["created_at"],
        })
        if up_to_seq is not None and seq > up_to_seq:
            continue
        for target in expanded:
            key = (p["sender"], target)
            if key not in edge_map:
                edge_map[key] = {
                    "from": p["sender"],
                    "to": target,
                    "count": 0,
                    "last_seq": seq,
                    "lastSeq": seq,
                    "lastKind": p["kind"],
                    "seqs": [],
                }
            edge_map[key]["count"] += 1
            edge_map[key]["last_seq"] = seq
            edge_map[key]["lastSeq"] = seq
            edge_map[key]["lastKind"] = p["kind"]
            edge_map[key]["seqs"].append(seq)

    reader_last_seq = max_seq
    if reader:
        rm = next((m for m in members_out if m["name"] == reader), None)
        if rm:
            reader_last_seq = rm["last_read_seq"]

    edges_out = sorted(edge_map.values(), key=lambda e: (-e["count"], -e["last_seq"]))
    threads_out, tasks_out, task_summary = build_threads_and_tasks(conn, swarm, members_out, posts_out, max_seq)
    # One drawer tab per participant, including all previous rounds of rework.
    handoffs = {}
    for p in posts_out:
        if p["kind"] not in ("handoff", "verification"):
            continue
        sender = p["sender"]
        item = handoffs.setdefault(sender, {"member":sender, "content":"", "filename":f"handoffs/{sender}.md"})
        item.update(content=item["content"] + f"#{p['seq']}  {p['body']}\n\n",
                    summary=summarize_line(p["body"]), updated_at=p["created_at"])
    docs_out = {
        "context_md": "\n".join(p["body"] for p in posts_out if p["kind"] in ("brief", "context")),
        "decisions_md": "\n\n".join(p["body"] for p in posts_out if p["kind"] in ("decision","verification","done")),
        "index_md": "\n".join(f"#{p['seq']}  @{p['sender']}  {summarize_line(p['body'])}" for p in posts_out),
        "handoffs": list(handoffs.values()),
    }
    swarm_meta = {
        "workflow": workflow(conn, swarm_id),
        "swarm_id": swarm["swarm_id"],
        "swarmId": swarm["swarm_id"],
        "space_id": swarm["space_id"],
        "spaceId": swarm["space_id"],
        "title": swarm["title"],
        "goal": swarm["goal"],
        "root_cwd": swarm["root_cwd"],
        "rootCwd": swarm["root_cwd"],
        "repo_main": swarm["repo_main"],
        "status": swarm["status"],
        **{k: swarm[k] for k in ("workspace_id","mode","base_sha","candidate_sha","review_status","reason","rounds")},
        "post_count": max_seq,
        "postCount": max_seq,
        "counts": counts,
        "task_summary": task_summary,
        "created_at": swarm["created_at"],
        "createdAt": swarm["created_at"],
        "updated_at": swarm["updated_at"],
        "updatedAt": swarm["updated_at"],
    }
    if swarm_meta["workflow"]=="dispatch" and conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_steps'").fetchone():
        swarm_meta["review_steps"] = [dict(r) for r in conn.execute(
            "SELECT seq,status FROM review_steps WHERE sid=? AND attempt=? ORDER BY seq",
            (swarm_id,journal.run(conn,swarm_id)["attempt"]))]
    return {
        "swarm": swarm_meta,
        "activeSwarm": swarm_meta,
        "members": members_out,
        "posts": posts_out,
        "edges": edges_out,
        "threads": threads_out,
        "tasks": tasks_out,
        "task_summary": task_summary,
        "docs": docs_out,
        "reader_last_seq": reader_last_seq,
    }
