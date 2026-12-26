"""End only verified idle Swarm children. Never remove a terminal record or a worktree."""
from __future__ import annotations

import json
import re
import time

import gitflow
import journal
from registry import Refused, Registry, digest, require, same_location
import terminals as core

UNKNOWN = "回收结果待核实"
STOPPED = "终端已回收，继续工作请用 revive"
TTL = 60


def policy(opts):
    settings = opts.get("recycle", {})
    require(isinstance(settings,dict) and settings.keys() <= {"enabled","completed_minutes","paused_minutes"},
            "回收策略配置无效")
    result = {"enabled":True,"completed_minutes":5,"paused_minutes":30,**settings}
    require(type(result["enabled"]) is bool and all(type(result[k]) is int and 0 <= result[k] <= 10080
            for k in ("completed_minutes","paused_minutes")), "回收等待时间必须是 0 到 10080 的整数分钟")
    return result


def expected_dir(sw,ws,m):
    if sw["mode"]=="research":
        return ws.root
    # After a fork the retired worker still belongs to the previous attempt.
    from swarm import storage
    sid = sw["swarm_id"]
    target = "candidate" if m["role"]=="verifier" else m["name"]
    match = re.fullmatch(r"swarm/("+re.escape(sid)+r"(?:-a[1-9][0-9]*)?)/"+re.escape(target),m["branch"] or "")
    require(match,"成员分支不匹配")
    return gitflow.target(storage(),match[1],target)[0]


def inspect(db,sw,m,t,parent,cwd):
    """Return a lease snapshot, never the address, cwd, prompts or command line."""
    sid,name = sw["swarm_id"],m["name"]
    require(m["role"] in ("worker","verifier") and m["agent_key"] in ("codex","agy","pi"),
            "非受管成员")
    require(t and t.get("state")=="live" and core.key(t)==m["terminal_address"],"原终端不在线")
    require(parent and parent.get("state")=="live" and core.key(parent)==sw["coordinator_address"]
            and t.get("parent")==parent["address"] and core.key(t)!=core.key(parent)
            and not parent.get("parent"),"主控身份已变化")
    labels = t.get("labels") or {}
    require(labels.get("hm.swarm")==sid and labels.get("hm.member")==name
            and t.get("name")==f"{sid}-{name}"[:32] and core.app(t)==m["agent_key"]
            and t.get("die_with_parent") is True and not t.get("keep"),"终端归属已变化")
    foreground = t.get("foreground") or {}
    require(same_location(t["cwd"],cwd) and (not foreground.get("cwd") or same_location(foreground["cwd"],cwd)),
            "成员目录已变化")
    status = (t.get("status") or {}).get("state")
    require(status in ("idle","done") and t.get("reported") is True and t.get("status_ms"),
            "工作中、待确认或状态不明","busy_terminal")
    require(not foreground.get("pid") or foreground["pid"]==t.get("pid"),"前台仍有子进程","busy_terminal")
    turn = t.get("turn")
    owned_turn = turn is not None and m["parked_turn"]==turn
    if not owned_turn and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='member_turns'").fetchone():
        owned_turn = db.execute("SELECT 1 FROM member_turns WHERE binding=? AND turn=?",
                                (m["terminal_address"],turn)).fetchone()
    require(owned_turn or (status=="idle" and turn==0 and m["parked_turn"] is None and not m["delivery_error"]),
            "等待轮次已变化，请核实接管状态")
    return (core.key(t),t.get("pid"),t["turn"],status,t["status_ms"],m["lifecycle"],m["parked_turn"])


def check_board(db,sw,m,automatic):
    sid,name = sw["swarm_id"],m["name"]
    require(m["lifecycle"] in ("active","killed") or
            (not automatic and m["lifecycle"]=="stopped" and m["delivery_error"]==UNKNOWN),"不在可回收状态")
    require(not automatic or m["delivery_error"]!=UNKNOWN,"上次回收待核实")
    if journal.available(db):
        pending = db.execute("SELECT id FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone()
        if pending:
            raise Refused(f"请先核实外部操作 #{pending[0]}")
    require(not db.execute("""SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                 AND state IN ('sending','sent','unconfirmed')""",(sid,name)).fetchone(),
            "存在未确认投递","busy_terminal")
    if sw["status"]=="active" and m["lifecycle"]!="killed":
        require(m["parked_turn"] is not None and not db.execute("""SELECT 1 FROM deliveries
                WHERE swarm_id=? AND recipient=? AND state='queued'""",(sid,name)).fetchone(),
                "活跃成员须先 park 且无待投递消息")


def due(sw,m,t,settings,now):
    if m["lifecycle"]=="killed" or sw["status"]=="archived":
        return True
    if sw["status"]=="paused":
        return now >= sw["updated_at"] + 60*settings["paused_minutes"]
    if sw["status"]=="completed":
        return now >= max(sw["updated_at"], t["status_ms"]/1000) + 60*settings["completed_minutes"]
    return False


def token(sw,name,leases,issued,revision):
    # Optimistic concurrency check only. Access control is enforced separately.
    payload = [issued,revision,sw["swarm_id"],sw["coordinator_address"],sw["status"],sw["updated_at"],name,leases]
    return str(issued)+"-"+digest(json.dumps(payload,sort_keys=True))


def close_one(db,sw,m,address,lease,automatic):
    """Caller holds the group's .ops lock. Fence deliveries before the final Core read."""
    sid,name = sw["swarm_id"],m["name"]
    db.execute("BEGIN IMMEDIATE")
    fresh = db.execute("SELECT * FROM swarms WHERE swarm_id=?",(sid,)).fetchone()
    member = db.execute("SELECT * FROM members WHERE swarm_id=? AND name=?",(sid,name)).fetchone()
    require(all(fresh[k]==sw[k] for k in ("status","updated_at","dispatcher","coordinator_address"))
            and member and all(member[k]==m[k] for k in ("terminal_address","lifecycle","parked_turn")),
            "任务或绑定已改变")
    check_board(db,fresh,member,automatic)
    stopped = "killed" if m["lifecycle"]=="killed" else "stopped"
    db.execute("UPDATE members SET lifecycle=?,delivery_error=? WHERE swarm_id=? AND name=?",
               (stopped,UNKNOWN,sid,name))
    op = journal.intent(db,sid,"reap",name)  # Durable before the external effect.
    try:
        reg = Registry()
        ws = reg.resolve(sw["workspace_id"],sw["mode"],sw["fingerprint"])
        cwd = expected_dir(sw,ws,m)
        parent = core.hc("get",address["parent"])
        t = core.hc("get",address["child"])
        require(inspect(db,sw,m,t,parent,cwd)==lease,"终端已变化，请重新预览","busy_terminal")
        if automatic:
            require(reg.recycle["enabled"] and due(sw,m,t,reg.recycle,time.time()),"回收策略已变化")
    except (Refused,OSError,gitflow.GitError):
        db.execute("UPDATE members SET lifecycle=?,delivery_error=? WHERE swarm_id=? AND name=?",
                   (m["lifecycle"],m["delivery_error"],sid,name))
        journal.settle(db,op,"skipped")
        db.commit()
        raise
    try:
        # Core has no conditional kill. Target the verified local ID, never a mutable name.
        ended = core.hc("kill",t["address"])
        require(ended.get("state")=="finished" and core.key(ended)==lease[0],"终端退出未确认")
    except Refused:
        journal.settle(db,op,"unknown")
        journal.event(db,sid,"reap_unknown",name,UNKNOWN)
        db.commit()
        raise Refused(UNKNOWN+"，禁止自动重试")
    reason = STOPPED if sw["status"] in ("active","paused") and stopped=="stopped" else "终端已回收"
    db.execute("""UPDATE members SET terminal_address=NULL,delivery_error=?,killed_at=?
                WHERE swarm_id=? AND name=?""",(reason,time.time(),sid,name))
    journal.settle(db,op)
    journal.event(db,sid,"reclaimed",name,("自动" if automatic else "手动")+"回收 · "+sw["status"])
    db.commit()


def reconcile(db,sw,op):
    """Acknowledge an interrupted intent without ever reissuing its kill."""
    sid,name = sw["swarm_id"],op["name"]
    m = db.execute("SELECT * FROM members WHERE swarm_id=? AND name=?",(sid,name)).fetchone()
    require(m and m["delivery_error"]==UNKNOWN and m["terminal_address"],"回收对象已变化")
    for row in core.hc("ls","--all","--label",f"hm.swarm={sid}")["terminals"]:
        if "/" in row["address"]:
            continue
        term = core.hc("get",row["address"])
        if core.key(term)!=m["terminal_address"]:
            continue
        require(term.get("labels",{}).get("hm.swarm")==sid and term["labels"].get("hm.member")==name,
                "原终端标签已变化")
        if term["state"]=="finished":
            db.execute("""UPDATE members SET terminal_address=NULL,delivery_error='终端已回收',killed_at=?
                          WHERE swarm_id=? AND name=?""",(time.time(),sid,name))
        else:
            require(term["state"]=="live","无法核实原终端")
            # Keep the fence in place until a separate, manual preview and confirmation.
            journal.event(db,sid,"reap_pending",name,"原终端仍在，需手动预览及确认")
        return
    raise Refused("没有可核实的原终端记录")


def sweep(db,reg,sw,rows,*,automatic=False,name=None,apply=False,ticket=None):
    """Preview, manual confirmation and dispatcher share exactly the same eligibility rules."""
    ws = reg.resolve(sw["workspace_id"],sw["mode"],sw["fingerprint"])
    result = dict(eligible=[],skipped=[],reclaimed=[],waiting=False)
    if automatic and not reg.recycle["enabled"]:
        return result
    targets = [m for m in rows if m["role"] in ("worker","verifier") and (not name or m["name"]==name)]
    require(not name or targets,"请选择本群执行者或验证者")
    live = core.live(sw,targets,strict=True)
    parent = live.get(sw["coordinator_address"])
    candidates,leases = [],{}
    now = time.time()
    for m in targets:
        if not automatic and not name and m["lifecycle"]!="active":
            continue
        if automatic and sw["status"]=="active" and m["lifecycle"]!="killed":
            continue
        t = live.get(m["terminal_address"])
        try:
            require(t,"原终端不在线")
            check_board(db,sw,m,automatic)
            lease = inspect(db,sw,m,t,parent,expected_dir(sw,ws,m))
            if automatic and not due(sw,m,t,reg.recycle,now):
                result["waiting"]=True
                continue
        except (Refused,gitflow.GitError,OSError) as exc:
            reason = str(exc) if isinstance(exc,Refused) else "工作目录不可用"
            result["skipped"].append(dict(name=m["name"],reason=reason))
            if isinstance(exc,Refused) and exc.code=="busy_terminal":
                result["waiting"]=True
            continue
        result["eligible"].append(m["name"])
        leases[m["name"]]=lease
        candidates.append((m,dict(child=t["address"],parent=parent["address"]),lease))
    if not automatic:
        issued = int(now)
        revision = 0
        result["pending"] = []
        if journal.available(db):
            revision = db.execute("SELECT coalesce(max(id),0) FROM intents WHERE sid=?",(sw["swarm_id"],)).fetchone()[0]
            result["pending"] = [dict(row) for row in db.execute(
                "SELECT id,name FROM intents WHERE sid=? AND verb='reap' AND state='pending'",(sw["swarm_id"],))]
        if apply:
            require(ticket and re.fullmatch("[0-9]{1,12}-[a-f0-9]{64}",ticket),"请先预览回收名单")
            issued = int(ticket.split("-")[0])
            require(0<=now-issued<=TTL and ticket==token(sw,name,leases,issued,revision),"名单已变化或过期，请重新预览")
        result["ticket"]=token(sw,name,leases,issued,revision)
        if not apply:
            return result
    for m,address,lease in candidates:
        try:
            close_one(db,sw,m,address,lease,automatic)
            result["reclaimed"].append(m["name"])
        except (Refused,gitflow.GitError,OSError) as exc:
            db.rollback()
            reason = str(exc) if isinstance(exc,Refused) else "回收未确认"
            result["skipped"].append(dict(name=m["name"],reason=reason))
            result["waiting"] |= isinstance(exc,Refused) and exc.code in ("busy_terminal","unconfirmed")
    return result
