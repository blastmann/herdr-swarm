"""Append-only local history, task assignments and crash-safe operation intents."""
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid

from registry import require, local_path

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs(
 sid TEXT PRIMARY KEY, wid TEXT NOT NULL, attempt INTEGER DEFAULT 1, seed TEXT DEFAULT '',
 after_seq INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS assignments(
 id INTEGER PRIMARY KEY, sid TEXT, attempt INTEGER, name TEXT, task_id TEXT, specialty TEXT,
 stage TEXT, writes INTEGER, active INTEGER DEFAULT 1, paused INTEGER DEFAULT 0, binding TEXT,
 spec TEXT, source TEXT DEFAULT '', UNIQUE(sid,attempt,name));
CREATE INDEX IF NOT EXISTS assignment_idx ON assignments(sid,name,active);
CREATE TABLE IF NOT EXISTS events(
 id INTEGER PRIMARY KEY, sid TEXT, attempt INTEGER, kind TEXT, actor TEXT, task_id TEXT,
 summary TEXT, parent_id INTEGER, created_at REAL);
CREATE INDEX IF NOT EXISTS event_idx ON events(sid,id);
CREATE TRIGGER IF NOT EXISTS immutable_event BEFORE UPDATE ON events
 BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER IF NOT EXISTS retain_event BEFORE DELETE ON events
 BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TABLE IF NOT EXISTS checkpoints(
 id INTEGER PRIMARY KEY,sid TEXT,attempt INTEGER,event_id INTEGER,summary TEXT,sha TEXT,
 payload TEXT,created_at REAL);
CREATE TABLE IF NOT EXISTS intents(
 id INTEGER PRIMARY KEY,sid TEXT,verb TEXT,name TEXT,state TEXT,created_at REAL);
CREATE TABLE IF NOT EXISTS requests(
 id INTEGER PRIMARY KEY,sid TEXT,name TEXT,created_at REAL);
CREATE INDEX IF NOT EXISTS spent_idx ON requests(sid);
CREATE TABLE IF NOT EXISTS reflections(
 id INTEGER PRIMARY KEY,sid TEXT,kind TEXT,summary TEXT,evidence INTEGER,status TEXT,created_at REAL);
CREATE TABLE IF NOT EXISTS memories(
 id INTEGER PRIMARY KEY,wid TEXT,sid TEXT,attempt INTEGER,kind TEXT,title TEXT,body TEXT,status TEXT,
 evidence INTEGER,author TEXT,verifier TEXT DEFAULT '',sha TEXT DEFAULT '',created_at REAL,
 stable TEXT,scope TEXT DEFAULT 'project',version INTEGER DEFAULT 1,source TEXT DEFAULT '',
 exported TEXT DEFAULT '',expires REAL DEFAULT 0,UNIQUE(wid,stable,version));
CREATE INDEX IF NOT EXISTS memory_idx ON memories(wid,status);
CREATE TABLE IF NOT EXISTS terms(
 term TEXT, memory INTEGER, PRIMARY KEY(term,memory));
CREATE TABLE IF NOT EXISTS night_jobs(
 job TEXT PRIMARY KEY,day TEXT,wid TEXT,sid TEXT,cutoff INTEGER,state TEXT,parent TEXT,child TEXT,
 created_at REAL, UNIQUE(day,wid));
PRAGMA user_version=4;
"""


def available(db):
    return db.execute("PRAGMA user_version").fetchone()[0] == 4


def migrate(db, path):
    version = db.execute("PRAGMA user_version").fetchone()[0]
    require(version in (0,4), "未知的本地状态版本")
    if version == 4:
        return
    from terminals import exclusive
    with exclusive(path.parent/"runtime"/"migration.lock", wait=8):
        if available(db):
            return
        if db.execute("SELECT 1 FROM swarms LIMIT 1").fetchone():
            folder = local_path(path.parent / "backups")
            folder.mkdir(mode=0o700, exist_ok=True)
            backup = folder / ("pre-04-" + uuid.uuid4().hex[:12] + ".sqlite3")
            copy = sqlite3.connect(backup)
            try:
                os.chmod(backup, 0o600)
                db.backup(copy)
                require(copy.execute("PRAGMA quick_check").fetchone()[0] == "ok", "状态备份未通过校验")
            finally:
                copy.close()
        db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + "\nCOMMIT;")


def run(db, sid):
    row = db.execute("SELECT * FROM runs WHERE sid=?", (sid,)).fetchone() if available(db) else None
    return dict(row) if row else dict(sid=sid, wid="", attempt=1, seed="", after_seq=0)


def assignment(db, sid, name):
    if available(db):
        row = db.execute("SELECT * FROM assignments WHERE sid=? AND name=? AND active=1", (sid,name)).fetchone()
        if row:
            return dict(row)
    return {}


def event(db, sid, kind, actor, summary, parent=None, task=None):
    from board import note
    text = note(summary)[:800]
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    if parent is None:
        parent = db.execute("SELECT MAX(id) FROM events WHERE sid=?", (sid,)).fetchone()[0]
    task = task or assignment(db,sid,actor).get("task_id","")
    return db.execute("""INSERT INTO events(sid,attempt,kind,actor,task_id,summary,parent_id,created_at)
        VALUES(?,?,?,?,?,?,?,?)""", (sid,run(db,sid)["attempt"],kind,actor,task,text,parent,time.time())).lastrowid


def bind(db, sw, ws, reg):
    """Import legacy seats only after validating the old project fingerprint."""
    sid = sw["swarm_id"]
    if run(db,sid)["wid"]:
        require(run(db,sid)["wid"] == ws.identity, "工作区身份已变化")
        return
    db.execute("INSERT INTO runs(sid,wid,seed) VALUES(?,?,?)", (sid,ws.identity,sw["base_sha"]))
    for m in db.execute("SELECT * FROM members WHERE swarm_id=? AND role!='coordinator'",(sid,)):
        key = m["role"] if m["role"] == "verifier" else ("developer" if sw["mode"]=="code" else "researcher")
        assign(db,sw,m["name"],m["name"],key,reg.roles[key]["stages"][0],reg.roles[key],m["brief"])
        db.execute("UPDATE assignments SET binding=? WHERE sid=? AND name=?",(m["terminal_address"],sid,m["name"]))
    event(db,sid,"plan","coordinator",sw["goal"] or "导入原有协作")
    db.commit()


def assign(db, sw, name, task, key, stage, spec, brief, source=""):
    sid = sw["swarm_id"]
    a = run(db,sid)["attempt"]
    writes = int(sw["mode"] == "code" and bool(set(spec["tools"]) & {"edit","write","shell"}))
    require(not db.execute("SELECT 1 FROM assignments WHERE sid=? AND attempt=? AND task_id=? AND active=1",
                           (sid,a,task)).fetchone(), "任务已有活跃成员，请先交接")
    db.execute("""INSERT INTO assignments(sid,attempt,name,task_id,specialty,stage,writes,spec,source)
                  VALUES (?,?,?,?,?,?,?,?,?)""",(sid,a,name,task,key,stage,writes,json.dumps(spec),source))
    db.execute("""INSERT INTO tasks(swarm_id,task_id,title,member_name,updated_at) VALUES(?,?,?,?,?)
                  ON CONFLICT(swarm_id,task_id) DO UPDATE SET member_name=excluded.member_name,
                  status='in_progress',completed_seq=0,title=excluded.title,updated_at=excluded.updated_at""",
               (sid,task,brief[:90],name,time.time()))
    event(db,sid,"assignment",name,f"{key} · {stage} · {brief[:300]}")


def intent(db, sid, verb, name):
    require(not db.execute("SELECT 1 FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone(),
            "上次外部操作结果未确认，请核对后 reconcile")
    n = db.execute("INSERT INTO intents(sid,verb,name,state,created_at) VALUES(?,?,?,'pending',?)",
                   (sid,verb,name,time.time())).lastrowid
    event(db,sid,"intent",name,f"{verb} #{n}")
    db.commit()
    return n


def settle(db, n, state="done"):
    db.execute("UPDATE intents SET state=? WHERE id=? AND state='pending'",(state,n))


def history(db, sid, after=0, attempt=None, limit=500):
    if not available(db):
        return []
    return [dict(x) for x in db.execute("""SELECT * FROM events WHERE sid=? AND id>?
            AND (? IS NULL OR attempt=?) ORDER BY id LIMIT ?""",(sid,after,attempt,attempt,limit))]


def checkpoint(db, sw, actor, summary, sha=None):
    sid = sw["swarm_id"]
    a = run(db,sid)
    refs = [dict(m) for m in db.execute("""SELECT name,submitted,last_read_seq,branch FROM members
            WHERE swarm_id=? AND lifecycle!='killed'""",(sid,))]
    state = dict(members=refs, tasks=[dict(x) for x in db.execute("SELECT * FROM tasks WHERE swarm_id=?",(sid,))],
                 memories=[list(m) for m in db.execute("""SELECT id,version FROM memories
                    WHERE wid=? AND status='confirmed'""",(a["wid"],))],
                 cursor=db.execute("SELECT max(seq) FROM posts WHERE swarm_id=?",(sid,)).fetchone()[0])
    head = sha if sha is not None else sw["candidate_sha"] or a["seed"]
    eid = event(db,sid,"checkpoint",actor,summary)
    cid = db.execute("""INSERT INTO checkpoints(sid,attempt,event_id,summary,sha,payload,created_at)
                    VALUES(?,?,?,?,?,?,?)""",(sid,a["attempt"],eid,summary,head,json.dumps(state),time.time())).lastrowid
    return dict(id=cid,sha=head,event_id=eid)


def reflect(db, sid, kind, summary, actor="system", evidence=None):
    from board import note
    summary = note(summary)[:1600]
    ref = event(db,sid,"reflection",actor,kind + " · " + summary)
    n = db.execute("""INSERT INTO reflections(sid,kind,summary,evidence,status,created_at)
            VALUES(?,?,?,?,?,?)""",(sid,kind,summary,evidence or ref,"pending",time.time())).lastrowid
    return dict(id=n,evidence=ref)


def budget(db, reg, sid):
    used = db.execute("SELECT COUNT(*) FROM requests WHERE sid=?", (sid,)).fetchone()[0] if available(db) else 0
    return {"used":used,"limit":reg.pi_limit,"enabled":"pi" in reg.agents}


def has_capacity(current):
    return current["limit"] is None or current["used"] < current["limit"]


def charge(db, reg, sid, name):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    current = budget(db,reg,sid)
    member = assignment(db,sid,name)
    allowed = bool(current["enabled"] and member and not member["paused"] and has_capacity(current))
    if allowed:
        db.execute("INSERT INTO requests(sid,name,created_at) VALUES(?,?,?)",(sid,name,time.time()))
        suffix = "" if current["limit"] is None else f"/{current['limit']}"
        event(db,sid,"request",name,f"Pi {current['used']+1}{suffix}")
    elif member and not member["paused"]:
        db.execute("UPDATE assignments SET paused=1 WHERE id=?",(member["id"],))
        db.execute("UPDATE members SET delivery_error='Pi 请求额度不足，成员已暂停' WHERE swarm_id=? AND name=?",
                   (sid,name))
        event(db,sid,"blocked",name,"Pi 请求额度不足，等待人工调整")
    return dict(allowed=allowed,**budget(db,reg,sid))
