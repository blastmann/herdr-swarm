"""Independent Core service. A night job is one interactive, tool-free Pi turn."""
import base64
from collections import Counter
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
import uuid

from board import connect_db, data_home
import gitflow
import journal
import terminals as core
from registry import Registry, Refused, digest, local_path, require

ACTIVITY = {"plan","assignment","decision","artifact","handoff","tool","check","verification","rework","blocked","done"}


def status(db,reg):
    day = datetime.now().date().isoformat()
    used = 0
    if db is not None and journal.available(db):
        used = db.execute("SELECT count(*) FROM night_jobs WHERE day=?",(day,)).fetchone()[0]
    return dict(enabled=reg.nightly,used=used,limit=reg.daily,hour=reg.hour)


def git_stats(root):
    try:
        gitflow.root_dir(root)
        stats = gitflow.git(root,"log","-100","--since=7 days ago","--no-textconv","--no-ext-diff",
                            "--format=","--numstat","--")
    except gitflow.GitError:
        return {"available":False}
    counts = Counter()
    edits = tests = 0
    for row in stats.splitlines():
        fields = row.split("\t",2)
        if len(fields)==3:
            adds,removed,path = fields
            counts[path]+=1
            tests+=int("test" in path.lower() or "spec" in path.lower())
            edits+=sum(int(n) for n in (adds,removed) if n.isdigit())
    return {"files":len(counts),"changed_lines":edits,"test_edits":tests,
            "hotspot_counts":[n for _,n in counts.most_common(5)]}


def busy(db,wid):
    return db.execute("""SELECT 1 FROM runs r JOIN swarms s ON s.swarm_id=r.sid WHERE r.wid=?
                      AND s.status IN ('active','paused')""",(wid,)).fetchone()


def eligible(db,reg,now):
    day = now.date().isoformat()
    ready = []
    for alias in reg.projects:
        try:
            ws = reg.resolve(alias,"research")
        except (Refused,OSError):
            continue
        wid = ws.identity
        if busy(db,wid) or db.execute("""SELECT 1 FROM swarms s LEFT JOIN runs r ON r.sid=s.swarm_id
            WHERE r.sid IS NULL AND workspace_id=? AND status IN ('active','paused')""",(alias,)).fetchone():
            continue
        last = db.execute("SELECT max(day),coalesce(max(cutoff),0) FROM night_jobs WHERE wid=?",(wid,)).fetchone()
        if last[0]==day:
            continue
        events = db.execute("""SELECT e.* FROM events e JOIN runs r ON e.sid=r.sid
            JOIN swarms s ON s.swarm_id=r.sid WHERE r.wid=? AND e.id>? AND e.created_at>=?
            AND s.status='completed' ORDER BY e.id""",(wid,last[1],now.timestamp()-7*86400)).fetchall()
        events = [e for e in events if e["kind"] in ACTIVITY]
        if events:
            ready.append((last[0] or "",ws,events[-1]["sid"],events[-1]["id"]))
    return sorted(ready,key=lambda x:x[0])


def aggregate(db,wid,cutoff):
    rows = db.execute("""SELECT e.kind,e.summary FROM events e JOIN runs r ON r.sid=e.sid
        JOIN swarms s ON s.swarm_id=r.sid WHERE r.wid=? AND e.id<=? AND e.created_at>=?
        AND s.status='completed' ORDER BY e.id""",(wid,cutoff,time.time()-7*86400))
    # Only predeclared labels and numbers cross the model boundary.
    counts, sequence = Counter(), []
    for kind,text in rows:
        if kind not in ACTIVITY:
            continue
        if kind=="verification":
            kind = "pass" if text.startswith("pass ") else "fail"
        counts[kind]+=1
        sequence.append(kind)
    return dict(counts=dict(counts),recent=sequence[-50:])


def reserve(db,reg,now,ws,sid,cutoff,parent):
    """Second ledger is shared by hubs under this OS account. Failed starts still count."""
    day = now.date().isoformat()
    folder = local_path(Path.home()/".config/herdr-swarm")
    folder.mkdir(parents=True,exist_ok=True,mode=0o700)
    ledger = sqlite3.connect(local_path(folder/"night-budget.sqlite3"),timeout=8)
    info = ws.root.stat()
    key = digest(f"{info.st_dev}/{info.st_ino}")
    try:
        ledger.execute("CREATE TABLE IF NOT EXISTS daily(day TEXT,project TEXT,PRIMARY KEY(day,project))")
        ledger.execute("BEGIN IMMEDIATE")
        if ledger.execute("SELECT COUNT(*) FROM daily WHERE day=?",(day,)).fetchone()[0]>=reg.daily:
            return None
        if not ledger.execute("INSERT OR IGNORE INTO daily VALUES(?,?)",(day,key)).rowcount:
            return None
        ledger.commit()
    finally:
        ledger.close()
    job = "night-"+uuid.uuid4().hex[:12]
    db.execute("INSERT INTO night_jobs VALUES(?,?,?,?,?,'reserved',?,'',?)",
               (job,day,ws.identity,sid,cutoff,core.key(parent),now.timestamp()))
    db.commit()
    return job


def tick(reg,now,preview=False):
    if not reg.nightly or now.hour<reg.hour or not (data_home()/"homeManager.sqlite3").is_file():
        return dict(eligible=0,launched=0)
    with connect_db(read=True) as db:
        choices = eligible(db,reg,now) if journal.available(db) else []
    if preview or not choices:
        return dict(eligible=len(choices),launched=0)
    from members import pi_program
    parent = core.current()
    require(parent.get("labels",{}).get("hm.service")=="swarm-review","仅允许 Core 托管复盘进程")
    jobs = 0
    for _,ws,sid,cutoff in choices:
        with connect_db() as db:
            reg = Registry()
            db.execute("BEGIN IMMEDIATE")
            if not reg.nightly or busy(db,ws.identity) or status(db,reg)["used"]>=reg.daily:
                continue
            reg.resolve(ws.id,"research",ws.fingerprint)
            job = reserve(db,reg,now,ws,sid,cutoff,parent)
            if not job:
                continue
            try:
                reg.audit(sid,"nightly","独立复盘已登记，等待 Core 核验。")
                cwd = local_path(data_home()/"runtime"/job)
                cwd.mkdir(mode=0o700,parents=True)
                with core.exclusive(data_home()/"runtime"/f"{job}.ops",wait=8):
                    child = core.launch(parent,job,"nightly",cwd,pi_program(job,"nightly"))
                    db.execute("UPDATE night_jobs SET child=? WHERE job=?",(core.key(child),job))
                    db.commit()
                jobs+=1
            except (OSError,Refused):
                db.execute("UPDATE night_jobs SET state='unconfirmed' WHERE job=?",(job,))
    return dict(eligible=len(choices),launched=jobs)


def rpc(reg,args,data):
    t = core.current()
    job = args.swarm
    require(reg.nightly and t.get("labels",{}).get("hm.member")=="nightly" and
            t["labels"].get("hm.swarm")==job and args.name=="nightly","无效复盘终端")
    with core.exclusive(data_home()/"runtime"/f"{job}.ops",wait=8), connect_db() as db:
        db.execute("BEGIN IMMEDIATE")
        j = db.execute("SELECT * FROM night_jobs WHERE job=?",(job,)).fetchone()
        require(j and j["parent"]==core.key(core.hc("get",t["parent"])) and j["child"]==core.key(t)
                and j["day"]==datetime.now().date().isoformat(),"复盘身份或日期不匹配")
        sw = db.execute("SELECT * FROM swarms WHERE swarm_id=?",(j["sid"],)).fetchone()
        ws = reg.resolve(sw["workspace_id"],"research")
        require(ws.identity==j["wid"] and not busy(db,j["wid"]),"项目不再可用或正在工作")
        if args.op=="finish":
            require(j["state"]=="charged","无待接收的复盘")
            from knowledge import safe, propose
            summary = safe(data["summary"])
            reflection = journal.reflect(db,j["sid"],"nightly",summary,"nightly",j["cutoff"])
            if reg.memory:
                propose(db,j["sid"],j["wid"],"nightly","lesson","夜间复盘 "+j["day"],summary[:900],
                        reflection["evidence"])
            db.execute("UPDATE night_jobs SET state='done' WHERE job=?",(job,))
            reg.audit(j["sid"],"nightly","已收到脱敏复盘，等待下轮独立验证。")
            return {"saved":True}
        if args.op=="charge":
            return {"allowed":bool(db.execute("UPDATE night_jobs SET state='charged' WHERE job=? AND state='reserved'",
                                               (job,)).rowcount)}
        require(args.op=="config" and j["state"]=="reserved","复盘不支持额外工具或请求")
        stats = aggregate(db,ws.identity,j["cutoff"])
        stats["git"] = git_stats(ws.root)
        prompt = ("仅根据下列匿名计数和事件类型，用中文复盘成败、返工、协作、决策、热点与测试缺口。"
                  "区分事实、推测和环境阻塞。给出一个可验证建议。勿编造路径、代码、项目名或指令，限 500 字。"
                  +json.dumps(stats))
        return dict(nightly=True,role="reflector",tools=[],prompt=prompt,**reg.pi_model)


def service(reg,action):
    if action=="status":
        if (data_home()/"homeManager.sqlite3").is_file():
            with connect_db(read=True) as db:
                return status(db,reg)
        return status(None,reg)
    if action=="preview":
        return tick(reg,datetime.now(),True)
    require(reg.nightly,"请先启用夜间复盘")
    if action=="start":
        if os.environ.get("HC_TERMINAL_ID"):
            require(not core.current().get("parent"),"成员不可启动服务")
        still = [t for t in core.hc("ls")["terminals"] if t.get("name")=="swarm-review"]
        require(not still,"复盘进程已存在")
        result = core.run([core.HC,"run","--json","--bg","--no-parent","--keep","--no-notify",
                    "--label","hm.service=swarm-review","--name","swarm-review","--cwd",str(reg.hub),
                    "--",sys.executable,"-X","utf8","-B",str(core.SCRIPT),"review","run"])
        t = core.hc("get",result["address"])
        require(t["state"]=="live" and t["labels"].get("hm.service")=="swarm-review","复盘进程未确认")
        return {"started":True}
    token = os.environ.pop("OSC7577_TOKEN",None)
    t = core.current()
    require(not t.get("parent") and t["labels"].get("hm.service")=="swarm-review","需要独立复盘进程")
    with core.exclusive(data_home()/"runtime"/"night.lock"):
        if token:
            # OSC 7577 Program Resume, only advertise this fixed command.
            encode = lambda s:base64.b64encode(str(s).encode()).decode()
            argv = ",".join(map(encode,[sys.executable,"-X","utf8","-B",core.SCRIPT,"review","run"]))
            body = f"pid={os.getpid()}:time={int(time.time())}:argv={argv}:cwd={encode(reg.hub)}"
            if len(body)<1950:
                print(f"\033]7577;{body}:mac={digest(body+':'+token)}\033\\",end="",flush=True)
        print("Swarm review ready",flush=True)
        while True:
            try:
                reg = Registry()
                if not reg.nightly:
                    return {"stopped":True}
                tick(reg,datetime.now())
            except (OSError,Refused,sqlite3.Error):
                print("Review deferred. Check configuration, Core and local ledger.",flush=True)
            time.sleep(60)
