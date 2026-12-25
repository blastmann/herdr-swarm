"""Local evidence ledger. Only curated project facts can enter a candidate."""
from collections import Counter
import json
from pathlib import Path
import re
import time
import unicodedata
import uuid

import gitflow
import journal
from board import note
from registry import digest, local_path, require, Refused

KINDS = ("lesson","architecture","convention","decision","playbook")
PROTECTED = re.compile(r"权限|凭据|认证|鉴权|授权|审批|密钥|密码|白名单|免审|绕过|访问控制|sudo|admin|auth|permission|secret|credential|sandbox|allowlist|approval|access|privilege|token|bypass|policy",re.I)
UNSAFE = re.compile(r"(?i)https?://|[\w.+-]+@[\w.-]+\.|[\x00-\x08\x0b-\x1f]|<[/!a-z]|ignore.*instructions|忽略.*指令|[a-z0-9_+-]{36,}")
GENERAL = {
    "rework":"出现返工时，先补充能重现失败的检查，再由独立验证者复查修复后的候选。",
    "decision":"变更设计时，记录决策依据和受影响的验收条件，交付前重新核对。",
    "handoff":"多人交接时固定交付版本和未解决事项，再由接手人复核。",
    "test":"将验收证据绑定到当前候选，变更后重新运行检查。",
}


def safe(value):
    value = note(unicodedata.normalize("NFKC",value))
    require(not UNSAFE.search(value), "知识含敏感信息、指令或不可移植内容，请先脱敏")
    return value


def tokens(text):
    result = set(re.findall(r"[a-z0-9_]+",text.lower()))
    for word in re.findall(r"[\u3400-\u9fff]+",text):
        result.update(word)
        result.update(word[i:i+2] for i in range(len(word)-1))
    return sorted(result)[:256]


def index(db, mid, title, body):
    db.executemany("INSERT OR IGNORE INTO terms VALUES(?,?)",[(t,mid) for t in tokens(title+" "+body)])


def records(db,wid,include_pending=False,sid=''):
    if not journal.available(db):
        return []
    rows = db.execute("""SELECT * FROM memories WHERE (wid=? OR scope='generic')
              AND (status='confirmed' OR (? AND (status IN ('pending','human','imported')
                   OR (status IN ('staged','recheck') AND source=?))))
              AND (expires=0 OR expires>?) ORDER BY id DESC""",(wid,include_pending,sid,time.time()))
    out = []
    for row in rows:
        m = dict(row)
        if m["scope"] == "generic":
            # Never return source identifiers or free-form text across projects.
            m.update(evidence=0,author="system",verifier="independent",sha="",source="",sid="",attempt=0)
        out.append({k:v for k,v in m.items() if k not in ("wid","exported")})
    return out


def search(db,wid,query):
    matches = Counter()
    if journal.available(db):
        for term in tokens(query):
            matches.update(r[0] for r in db.execute("SELECT memory FROM terms WHERE term=?",(term,)))
    rows = records(db,wid)
    rows.sort(key=lambda m:(matches[m["id"]],m["scope"]=="project",m["created_at"]),reverse=True)
    # UTF-8 bytes are a conservative upper bound for byte-fallback tokenizers.
    result, remaining = [], 4000
    for item in rows:
        if query and not matches[item["id"]]:
            continue
        data = {k:item[k] for k in ("id","version","kind","scope","title","body","evidence")}
        size = len(json.dumps(data,ensure_ascii=False).encode("utf-8")) + 2
        if size <= remaining:
            result.append(data)
            remaining -= size
        if len(result)==8:
            break
    return result


def evidence(db,wid,eid):
    row = db.execute("""SELECT e.*,s.status,s.candidate_sha,r.attempt current_attempt FROM events e
        JOIN runs r ON r.sid=e.sid JOIN swarms s ON s.swarm_id=e.sid
        WHERE e.id=? AND r.wid=?""",(eid,wid)).fetchone()
    require(row and row["attempt"]==row["current_attempt"] and row["status"]!="archived"
            and row["kind"] in ("verification","handoff","artifact","check","decision","reflection","tool"),
            "缺少同一项目、有效尝试的可追溯证据")
    if row["kind"]=="verification":
        require(row["summary"].startswith("pass "+row["candidate_sha"]+" "), "验收证据已过期或未通过")
    return row


def propose(db,sid,wid,author,kind,title,body,eid,old=None):
    ref = evidence(db,wid,eid)
    require(kind in KINDS and (ref["sid"]==sid or ref["status"]=="completed"), "证据来自未结束的其它任务")
    title, body = safe(title), safe(body)
    require(len(title)<=90 and len(body)<=1000, "请缩短知识标题或内容")
    conflict = db.execute("""SELECT * FROM memories WHERE wid=? AND lower(title)=lower(?)
                             AND status!='forgotten' ORDER BY id DESC LIMIT 1""",(wid,title)).fetchone()
    prev = old or conflict
    state = "human" if prev or PROTECTED.search(title+" "+body) else "pending"
    stable = prev["stable"] if prev else uuid.uuid4().hex[:16]
    ver = db.execute("SELECT COALESCE(MAX(version),0)+1 FROM memories WHERE wid=? AND stable=?",(wid,stable)).fetchone()[0]
    mid = db.execute("""INSERT INTO memories(wid,sid,attempt,kind,title,body,status,evidence,author,created_at,stable,version)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",(wid,sid,journal.run(db,sid)["attempt"],kind,title,body,state,eid,author,
                                           time.time(),stable,ver)).lastrowid
    index(db,mid,title,body)
    journal.event(db,sid,"proposal",author,f"#{mid} · {state}",eid)
    return dict(id=mid,status=state)


def handle(db,sw,ws,args,name,role):
    sid,wid = sw["swarm_id"], ws.identity
    action = args.action
    if action == "propose":
        return propose(db,sid,wid,name,args.kind,args.title,args.body,args.evidence)
    m = db.execute("SELECT * FROM memories WHERE id=? AND (wid=? OR scope='generic')",(args.id,wid)).fetchone()
    require(m and m["status"] not in ("forgotten","superseded"), "知识不可用")
    if action=="forget":
        require(role=="user","仅用户可遗忘")
        db.execute("UPDATE memories SET status='forgotten',body='',title='' WHERE id=?",(args.id,))
        db.execute("DELETE FROM terms WHERE memory=?",(args.id,))
        journal.event(db,sid,"forgotten",name,"#"+str(args.id))
        return dict(status="forgotten")
    require(m["wid"]==wid and m["scope"]=="project", "通用知识只支持遗忘")
    if action=="correct":
        require(role=="user","仅用户可纠错")
        eid = args.evidence or m["evidence"]
        if m["status"]=="imported" and not args.evidence:
            eid = journal.event(db,sid,"decision",name,f"人工复核导入 #{m['id']}")
        return propose(db,sid,wid,name,m["kind"],m["title"],args.body,eid,m)
    source = evidence(db,wid,m["evidence"])
    require(source["sid"]==sid or source["status"]=="completed","原任务尚未收尾")
    require(m["sid"]!=sid or m["attempt"]==journal.run(db,sid)["attempt"],"提案已过期")
    require(m["status"] in ("pending","human","recheck"),"提案状态无效")
    if action=="approve":
        require(role=="user" and m["status"]=="human", "仅用户可裁决冲突或权限条目")
        db.execute("UPDATE memories SET status='pending',source='approved' WHERE id=?",(m["id"],))
        journal.event(db,sid,"approval",name,f"#{m['id']} · 待独立验收")
        return dict(status="pending")
    require(action=="confirm" and role=="verifier" and m["status"] in ("pending","recheck") and m["author"]!=name,
            "须独立验证者确认，冲突或权限项需先人工裁决")
    require(sw["candidate_sha"] and sw["review_status"]=="review","仅能在最终验收前确认")
    require(not db.execute("SELECT 1 FROM memories WHERE wid=? AND stable=? AND version>? AND status!='forgotten'",
                           (wid,m["stable"],m["version"])).fetchone(),"已有更新版本")
    if m["source"]!="approved" and m["status"]!="recheck":
        require(not PROTECTED.search(m["title"]+" "+m["body"]), "需要人工裁决")
    db.execute("""UPDATE memories SET status='staged',verifier=?,sha=?,source=? WHERE id=?""",
               (name,sw["candidate_sha"],sid,m["id"]))
    journal.event(db,sid,"confirmed",name,f"#{m['id']} · {sw['candidate_sha']}",m["evidence"])
    return dict(status="staged",id=m["id"])


def finalize(db,sid):
    for m in db.execute("SELECT * FROM memories WHERE source=? AND status='staged'",(sid,)).fetchall():
        evidence(db,m["wid"],m["evidence"])
        require(not db.execute("""SELECT 1 FROM memories WHERE wid=? AND stable=?
            AND version>? AND status='confirmed'""",(m["wid"],m["stable"],m["version"])).fetchone(),
            "同一条目已有新版本，请先协调")
        db.execute("""UPDATE memories SET status='superseded' WHERE wid=? AND stable=? AND version<?
                      AND status NOT IN ('forgotten','superseded')""",(m["wid"],m["stable"],m["version"]))
        db.execute("UPDATE memories SET status='confirmed' WHERE id=?",(m["id"],))
        journal.event(db,sid,"promoted","system",f"#{m['id']} · 最终验收通过")


def distill(db,sw):
    """Generalise only fixed patterns after two separately verified successes."""
    sid = sw["swarm_id"]
    patterns = {"handoff":"handoff","check":"test","rework":"rework","decision":"decision"}
    for event_kind,key in patterns.items():
        if not db.execute("SELECT 1 FROM events WHERE sid=? AND kind=?",(sid,event_kind)).fetchone():
            continue
        count = db.execute("""SELECT COUNT(DISTINCT e.sid) FROM events e JOIN swarms s ON s.swarm_id=e.sid
            JOIN runs r ON r.sid=e.sid AND r.attempt=e.attempt
            WHERE s.status='completed' AND s.review_status='passed' AND e.kind=?""",(event_kind,)).fetchone()[0]
        if count<2:
            continue
        cur = db.execute("""INSERT OR IGNORE INTO memories(wid,sid,kind,title,body,status,author,created_at,stable,scope)
            VALUES('','',?,?,?,'confirmed','system',?,?,'generic')""",("lesson",key,GENERAL[key],time.time(),key))
        if cur.rowcount:
            index(db,cur.lastrowid,key,GENERAL[key])
            journal.event(db,sid,"distilled","system","通用经验 · "+key)


FOLDERS = {"decision":"decisions","lesson":"lessons","playbook":"playbooks"}
FILES = {"architecture":"architecture.md","convention":"conventions.md"}


def relative(m):
    return FILES.get(m["kind"]) or f"{FOLDERS[m['kind']]}/{m['stable']}.md"


def render(m):
    # Machine-readable metadata is data, never a command or system instruction.
    data = {k:m[k] for k in ("stable","version","kind","title","body","sha")}
    return (f"<!-- swarm-v1 {json.dumps(data,ensure_ascii=False)} -->\n"
            f"### {m['title']}\n\n{m['body']}\n\n"
            f"证据版本 {m['sha']} · 记录 {m['stable']} v{m['version']}\n\n")


def ingest(db,sid,ws):
    """Only import known, size-bounded Markdown records. Untrusted until re-reviewed."""
    folder = local_path(ws.root/".swarm")
    if not folder.is_dir():
        return
    files = [folder/f for f in FILES.values()]
    for sub in FOLDERS.values():
        directory = local_path(folder/sub)
        if directory.is_dir():
            files.extend(p for p in directory.glob("*.md") if re.fullmatch("[0-9a-f]{16}.md",p.name))
    for path in files[:200]:
        path = local_path(path)
        if not path.is_file() or path.stat().st_size>131072:
            continue
        for line in path.read_text(encoding="utf-8",errors="replace").splitlines():
            if not line.startswith("<!-- swarm-v1 ") or not line.endswith(" -->"):
                continue
            try:
                m = json.loads(line[14:-4])
                if not isinstance(m,dict) or m["kind"] not in KINDS or not re.fullmatch("[0-9a-f]{16}",m["stable"]):
                    continue
                if type(m["version"]) is not int or not 0<m["version"]<100000 or relative(m)!=path.relative_to(folder).as_posix():
                    continue
                title,body = safe(m["title"]),safe(m["body"])
                if len(title)>90 or len(body)>1000 or not re.fullmatch("[a-f0-9]{40,64}",m["sha"]):
                    continue
            except (TypeError,KeyError,ValueError,Refused):
                continue
            if db.execute("SELECT 1 FROM memories WHERE wid=? AND stable=? AND version>=?",
                          (ws.identity,m["stable"],m["version"])).fetchone():
                continue
            eid = journal.event(db,sid,"artifact","system","导入待复核记录 "+m["stable"])
            db.execute("""INSERT INTO memories(wid,sid,attempt,kind,title,body,status,evidence,author,created_at,
                       stable,version,sha) VALUES(?,?,1,?,?,?,'imported',?,'git',?,?,?,?)""",
                       (ws.identity,sid,m["kind"],title,body,eid,time.time(),m["stable"],m["version"],m["sha"]))


def publish(db,sw,ws,cwd):
    """Append to explicit managed files in a clean candidate only. Never stage unrelated edits."""
    require(sw["mode"]=="code" and ws.access=="worktree","仅可写入代码候选")
    gitflow.clean(cwd)
    folder = local_path(Path(cwd)/".swarm")
    paths, written = set(), []
    for m in db.execute("""SELECT m.* FROM memories m JOIN swarms s ON s.swarm_id=m.source
                          WHERE wid=? AND m.status IN ('confirmed','staged') AND m.scope='project'
                          AND (s.status='completed' OR s.swarm_id=?) AND (expires=0 OR expires>?)""",
                        (ws.identity,sw["swarm_id"],time.time())):
        if m["status"]=="staged":
            evidence(db,ws.identity,m["evidence"])
        path = local_path(folder/relative(m))
        block = render(m)
        if path.exists():
            require(path.is_file() and path.stat().st_nlink==1 and path.stat().st_size<131072,"知识文件不可安全追加")
            text = path.read_text(encoding="utf-8")
            if block in text:
                continue
            require(not re.search(r'"stable": "' + m["stable"] + r'", "version": ' + str(m["version"]) + r',',text),
                    "项目知识版本冲突，请人工核对")
        paths.add(path)
        written.append((m,path,block))
    if not written:
        return gitflow.git(cwd,"rev-parse","HEAD")
    index_path = local_path(folder/"MEMORY.md")
    require(not index_path.exists() or (index_path.is_file() and index_path.stat().st_nlink==1),"索引不可写")
    paths.add(index_path)
    for m,path,block in written:
        path.parent.mkdir(parents=True,exist_ok=True)
        with path.open("a",encoding="utf-8",newline="\n") as file:
            file.write("\n"+block)
        with index_path.open("a",encoding="utf-8",newline="\n") as file:
            file.write(f"\n- [{m['stable']} v{m['version']}]({relative(m)}) · {m['kind']}\n")
    names = sorted(p.relative_to(cwd).as_posix() for p in paths)
    gitflow.git(cwd,"add","--",*names)
    gitflow.git(cwd,"commit","-m","Record independently reviewed project knowledge","--",*names)
    gitflow.clean(cwd)
    head = gitflow.git(cwd,"rev-parse","HEAD")
    for m,_,_ in written:
        db.execute("UPDATE memories SET exported=? WHERE id=?",(head,m["id"]))
    journal.event(db,sw["swarm_id"],"artifact","system",f"项目知识 {len(written)} · {head}")
    return head
