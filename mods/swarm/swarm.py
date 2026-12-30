#!/usr/bin/env python3
"""Herdr Swarm for Windows, macOS and Linux. Shared JSON CLI for the GPUI mod and agents."""
from __future__ import annotations

import argparse
from contextlib import nullcontext
import copy
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

from board import (connect_db, data_home, database_path, insert_post, note, serialize_swarm_detail,
                   validate_member_name, workflow)
import gitflow
import journal
import knowledge
import members
import nightly
import recycle
import roles
import startup_trust
from registry import Registry, Refused, digest, require, local_path
import terminals as core
from terminals import exclusive


def storage():
    db = database_path()
    if db.name != "swarm.sqlite3":
        legacy = local_path(Path.home() / ".herdr/worktrees" / (db.stem + "-swarm"))
        if legacy.is_dir():
            return str(legacy)
    return str(local_path(data_home() / "worktrees"))


def query(db, sid):
    row = db.execute("SELECT * FROM swarms WHERE swarm_id=?", (sid,)).fetchone()
    require(row, "找不到指定 Swarm")
    return row


def roster(db, sid):
    return db.execute("SELECT * FROM members WHERE swarm_id=? ORDER BY created_at", (sid,)).fetchall()


def project(reg, sw):
    return reg.resolve(sw["workspace_id"], sw["mode"], sw["fingerprint"])


def snapshot_project(reg, sw):
    try:
        return project(reg, sw)
    except Refused:
        if sw["status"] != "completed" or sw["mode"] != "research":
            raise
        item = reg.projects.get(sw["workspace_id"])
        if not isinstance(item, dict) or item.get("access") != "worktree":
            raise
        clone = copy.copy(reg)
        clone.projects = {**reg.projects, sw["workspace_id"]: {**item, "access": "read"}}
        return project(clone, sw)


def controller(db, sid, reg, workspace, mode, goal, title, t, base, *, dispatch=None):
    identity = core.key(t)
    agent = core.app(t)
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    reg.remember(workspace)
    now = time.time()
    db.execute("""INSERT INTO swarms(swarm_id,workspace_id,fingerprint,mode,base_sha,space_id,
                  title,goal,coordinator_address,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
               (sid, workspace.id, workspace.fingerprint, mode, base, digest(t["address"]),
                title, goal, identity, now, now))
    db.execute("""INSERT INTO members(swarm_id,name,role,agent_key,agent_label,terminal_address,created_at)
                  VALUES(?,'coordinator','coordinator',?,?,?,?)""", (sid, agent, agent, identity, now))
    db.execute("INSERT INTO runs(sid,wid,seed) VALUES(?,?,?)",(sid,workspace.identity,base))
    journal.event(db,sid,"plan","coordinator",goal)
    if reg.memory:
        knowledge.ingest(db,sid,workspace)
        for item in knowledge.search(db,workspace.identity,goal):
            journal.event(db,sid,"recall","coordinator",f"#{item['id']} v{item['version']}")
    insert_post(db, sid, "coordinator", goal, "brief")
    if dispatch is None:
        db.commit()
    else:
        # The board, request identity and initial seat must appear together.
        db.execute("INSERT INTO dispatches(sid,request_key,payload) VALUES(?,?,?)",(sid,*dispatch))
        journal.event(db,sid,"dispatch","coordinator","单人只读派发，主控复核")


def dispatch(reg, args):
    """One read-only seat, same roster, launch, delivery and recovery as a team."""
    parent = core.current()
    cwd = core.check_controller(reg, parent)
    ws = reg.select(args.workspace_id, "research", cwd)
    goal = note(args.goal)
    title = note(args.title or goal[:50])
    args.name = validate_member_name(args.name)
    args.brief = note(args.brief or goal)
    require(re.fullmatch("[a-zA-Z0-9_-]{1,80}", args.request_id), "需要稳定的派发引用")
    key = digest(json.dumps([core.key(parent), args.request_id]))
    payload = digest(json.dumps([ws.identity,goal,title,args.name,args.agent,args.specialty,args.brief]))
    # Serialize the first open of a new local DB as well as duplicate launches.
    lock = data_home()/"runtime"/("dispatch-"+core.key(parent)+".lock")
    with exclusive(lock, wait=10), connect_db() as db:
        db.execute("BEGIN IMMEDIATE")
        prior = db.execute("SELECT * FROM dispatches WHERE request_key=?", (key,)).fetchone()
        if prior:
            sw = query(db,prior["sid"])
            project(reg,sw)
            require(prior["payload"]==payload and sw["coordinator_address"]==core.key(parent),
                    "派发引用已用于其他任务，请核对原记录")
            return dict(swarm_id=sw["swarm_id"], workflow="dispatch", reused=True,
                        status=sw["status"], review_status=sw["review_status"])
        sid = "sw-" + uuid.uuid4().hex[:8]
        controller(db,sid,reg,ws,"research",goal,title,parent,"",dispatch=(key,payload))
        sw = query(db,sid)
        argv = register_member(db,reg,sw,args)
        with exclusive(data_home()/"runtime"/f"{sid}.ops", wait=10):
            db.commit()
            try:
                bind_dispatcher(db,sid,reg,parent)
            except Refused:
                pause(db,sid,"调度器启动未确认，请核对后接管")
                raise
            reg.audit(sid,"coordinator","单人只读派发，主控已绑定。")
            member = start_member(db,reg,sw,ws,parent,args.name,"worker",args.agent,argv)
    return dict(swarm_id=sid,workspace_id=ws.id,mode="research",workflow="dispatch",
                reused=False,board_open=reg.open_board and core.open_panel(parent,sid),**member)


def begin(reg, args):
    t = core.current()
    cwd = core.check_controller(reg, t)
    ws = reg.select(args.workspace_id, args.mode, cwd)
    goal = note(args.goal)
    title = note(args.title or goal[:50])
    sid = "sw-" + uuid.uuid4().hex[:8]
    base = gitflow.baseline(str(ws.root)) if args.mode == "code" else ""
    with connect_db() as db:
        controller(db, sid, reg, ws, args.mode, goal, title, t, base)
        try:
            bind_dispatcher(db, sid, reg, t)
        except Refused:
            pause(db, sid, "调度器启动未确认，请核对后接管")
            raise
    reg.audit(sid, "coordinator", "主控已绑定，等待成员。")
    return {"swarm_id": sid, "workspace_id": ws.id, "mode": args.mode, "base_sha": base,
            "board_open": reg.open_board and core.open_panel(t, sid)}


def pause(db, sid, reason):
    db.execute("UPDATE swarms SET status='paused',reason=?,updated_at=? WHERE swarm_id=? AND status='active'",
               (reason,time.time(),sid))
    journal.event(db,sid,"blocked","system",reason)
    db.commit()


def bind_dispatcher(db, sid, reg, t):
    cwd = reg.hub or project(reg, query(db, sid)).root
    daemon = core.start_dispatcher(t, sid, cwd)
    db.execute("UPDATE swarms SET dispatcher=? WHERE swarm_id=?", (core.key(daemon), sid))
    db.commit()


def upgrade_paused_dispatcher(db,sw,reg,rows):
    # Only a deliberate resume may rotate a legacy dispatcher. An old process
    # observes the changed binding and leaves without delivering any new work.
    if sw["status"]!="paused":
        return
    running = core.live(sw,rows)
    daemon = running.get(sw["dispatcher"])
    if not daemon or daemon.get("labels",{}).get("hm.protocol")=="4":
        return
    parent = running.get(sw["coordinator_address"])
    require(parent,"原主控离线，请改用 takeover")
    core.check_controller(reg,parent,sw)
    bind_dispatcher(db,sw["swarm_id"],reg,parent)


def snapshot(reg, sid=None):
    if os.environ.get("HC_TERMINAL_ID"):
        require(not core.current().get("labels",{}).get("hm.swarm"),"成员请通过 board 读取本群")
    output = {"workspaces": reg.list(), "swarms": [], "active": None, "activeSwarm": None,
              "members": [], "posts": [], "edges": [], "installed_agents": []}
    if not database_path().is_file():
        return output
    with connect_db(read=True) as db:
        allowed = {}
        for sw in db.execute("SELECT * FROM swarms WHERE status!='archived' ORDER BY updated_at DESC"):
            try:
                ws = snapshot_project(reg, sw)
            except (Refused, OSError):
                continue
            allowed[sw["swarm_id"]] = (sw, ws)
            summary = {k: sw[k] for k in ("swarm_id","workspace_id","title","status","updated_at")}
            summary["swarmId"] = sw["swarm_id"]
            summary.update(workflow=workflow(db,sw["swarm_id"]),review_status=sw["review_status"],
                           candidate_sha=sw["candidate_sha"])
            summary["post_count"] = db.execute("SELECT count(*) FROM posts WHERE swarm_id=?", (sw["swarm_id"],)).fetchone()[0]
            summary["member_count"] = len(roster(db, sw["swarm_id"]))
            output["swarms"].append(summary)
        if not sid:
            sid = next(iter(allowed), None)
        if sid:
            require(sid in allowed, "工作区不可用或授权已改变")
            sw, ws = allowed[sid]
            live = core.live(sw, roster(db, sid))
            detail = serialize_swarm_detail(db, sw, live)
            meta = detail["swarm"]
            meta["launch_permissions"] = reg.cli_permissions
            meta.update(attempt=journal.run(db,sid)["attempt"],budget=journal.budget(db,reg,sid),
                        review=nightly.status(db,reg),recycle=reg.recycle)
            if journal.available(db):
                meta["events"] = [dict(r) for r in db.execute(
                    "SELECT * FROM events WHERE sid=? ORDER BY id DESC LIMIT 500",(sid,))][::-1]
                meta["checkpoints"] = [dict(r) for r in db.execute(
                    "SELECT id,attempt,event_id,summary,sha,created_at FROM checkpoints WHERE sid=?",(sid,))]
                meta["memories"] = knowledge.records(db,ws.identity,True,sid) if reg.memory else []
                meta["reflections"] = [dict(r) for r in db.execute("""SELECT * FROM reflections WHERE sid IN
                    (SELECT sid FROM runs WHERE wid=?) ORDER BY id DESC LIMIT 100""",(ws.identity,))]
                meta["pending"] = [dict(r) for r in db.execute(
                    "SELECT * FROM intents WHERE sid=? AND state='pending'",(sid,))]
            if sw["status"] == "active" and sw["dispatcher"] not in live:
                detail["swarm"].update(status="paused", reason="调度中断，请主控执行接管")
            output.update(active=detail, **{k: detail[k] for k in ("activeSwarm","members","posts","edges")})
    return output


def actor(db, sw, args):
    # GUI exec has no HC_TERMINAL_ID. Agent commands must match the actual terminal binding.
    if not os.environ.get("HC_TERMINAL_ID") and args.command in ("diff", "set", "post", "memory", "reflect", "reap"):
        require(args.command != "post" or args.sender == "user", "无法确认发帖人")
        return "user", "user", None
    t = core.current()
    m = db.execute("SELECT * FROM members WHERE swarm_id=? AND terminal_address=? AND lifecycle='active'",
                   (sw["swarm_id"], core.key(t))).fetchone()
    require(m and core.app(t) == m["agent_key"], "终端未绑定此群")
    if m["role"] == "coordinator":
        core.check_controller(Registry(), t, sw)
        require(core.key(t) == sw["coordinator_address"], "主控绑定已改变")
    else:
        members.valid(Registry(),m,journal.assignment(db,sw["swarm_id"],m["name"]))
        require(t["labels"].get("hm.swarm") == sw["swarm_id"] and t["labels"].get("hm.member") == m["name"]
                and core.key(core.hc("get", t["parent"])) == sw["coordinator_address"], "成员父级不匹配")
    require(not getattr(args, "sender", None) or args.sender == m["name"], "发帖人不匹配")
    return m["name"], m["role"], t


def register_member(db, reg, sw, args):
    sid = sw["swarm_id"]
    name = validate_member_name(args.name)
    role = args.role
    require((name == "verifier") == (role == "verifier"), "验证者固定使用 verifier 名称")
    require(sw["review_status"] not in ("passed", "exhausted"), "本轮验收已结束")
    key,stage,spec = roles.select(reg,sw,args)
    if spec["extends"]=="ops_observer":
        ws = project(reg,sw)
        require(reg.hub is not None and ws.access=="read" and core.same_location(ws.root,reg.hub),
                "运维观察员仅限显式注册为只读的入口目录")
    if workflow(db,sid)=="dispatch":
        require(sw["mode"]=="research" and role=="worker" and spec["extends"] in
                ("researcher","planner","architect","reviewer","ops_observer"), "单人派发仅支持只读调查和审阅")
        require(not db.execute("SELECT 1 FROM assignments WHERE sid=? AND active=1",(sid,)).fetchone(),
                "单人派发已有执行者，无法追加席位")
    task = validate_member_name(args.task or name)
    argv = members.program(reg,sid,name,args.agent)
    brief = note(args.brief)
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    rows = roster(db, sid)
    a = journal.run(db,sid)["attempt"]
    previous = next((m for m in rows if m["name"]==name),None)
    if previous:
        require(previous["lifecycle"]=="killed" and not db.execute(
            "SELECT 1 FROM assignments WHERE sid=? AND name=? AND attempt=?", (sid,name,a)).fetchone(),
            "本次尝试中名称已占用，恢复请用 revive")
        require(previous["terminal_address"] not in core.live(sw,rows),"同名旧终端仍在运行，请先人工核实")
        db.execute("DELETE FROM members WHERE swarm_id=? AND name=?",(sid,name))
    cap = reg.max_workers if role == "worker" else reg.max_verifiers
    require(sum(m["role"] == role and m["lifecycle"]!="killed" for m in rows) < cap, "超过本轮成员上限")
    if role=="verifier" and sw["mode"]=="code":
        require(sw["candidate_sha"], "请先集成候选分支")
    if role=="worker" and sw["candidate_sha"]:
        require(spec["extends"] in ("reflector","curator","reviewer") or sw["review_status"]=="rework",
                "已有候选版本，不能追加实现者")
    last = db.execute("""SELECT a.*,m.submitted FROM assignments a JOIN members m
                        ON m.swarm_id=a.sid AND m.name=a.name WHERE a.sid=? AND attempt=? AND task_id=?
                        ORDER BY a.id DESC LIMIT 1""",(sid,a,task)).fetchone()
    source = ""
    if last and last["writes"]:
        require(set(spec["tools"]) & {"edit","write","shell"},"实现任务必须交给可写角色")
        source = last["source"] or last["submitted"]
    db.execute("""INSERT INTO members(swarm_id,name,role,agent_key,agent_label,brief,lifecycle,
                workspace_mode,created_at) VALUES(?,?,?,?,?,?,'starting',?,?)""",
               (sid,name,role,args.agent,args.agent,brief,"worktree" if sw["mode"] == "code" else "inherit",time.time()))
    journal.assign(db,sw,name,task,key,stage,spec,brief,source)
    insert_post(db, sid, "coordinator", brief, "brief", [name])
    return argv


def add_member(db, reg, sw, ws, parent, args):
    name = validate_member_name(args.name)
    argv = register_member(db,reg,sw,args)
    db.commit()
    return start_member(db, reg, sw, ws, parent, name, args.role, args.agent, argv)


def start_member(db, reg, sw, ws, parent, name, role, agent, argv, resume=False):
    sid = sw["swarm_id"]
    ns = members.namespace(db,sid)
    a = journal.assignment(db,sid,name)
    require(a,"原席位已交接")
    branch = ""
    cwd = str(ws.root)
    op = journal.intent(db,sid,"launch",name)
    try:
        if sw["mode"] == "code":
            target = "candidate" if role == "verifier" else name
            existing = gitflow.target(storage(),ns,target)[0].exists()
            if (resume and existing) or role == "verifier":
                cwd = gitflow.validate(str(ws.root), storage(), ns, target)
                branch = f"swarm/{ns}/{target}"
            else:
                require(not resume or not next(m for m in roster(db,sid) if m["name"]==name)["branch"],
                        "原工作树丢失，请先人工核查")
                seed = a["source"] or journal.run(db,sid)["seed"]
                cwd,branch = gitflow.prepare(str(ws.root),storage(),ns,name,sw["base_sha"],seed)
        project(Registry(), sw)
        child = core.launch(parent,sid,name,cwd,argv)
        binding = core.key(child)
        if role=="verifier":
            require(not db.execute("SELECT 1 FROM assignments WHERE sid=? AND binding=? AND writes=1",
                                   (sid,binding)).fetchone(),"不得自行验收")
        flags = [] if agent=="pi" else core.permission_flags(agent, reg.cli_permissions)
        current_member = db.execute(
            "SELECT last_read_seq,last_post_seq FROM members WHERE swarm_id=? AND name=?",
            (sid, name),
        ).fetchone()
        db.execute("""UPDATE members SET terminal_address=?,branch=?,argv_json=?,lifecycle='active',
                    parked_turn=NULL,killed_at=NULL,delivery_error='' WHERE swarm_id=? AND name=?""",
                   (binding,branch,json.dumps(flags),sid,name))
        db.execute("UPDATE assignments SET binding=? WHERE id=?",(binding,a["id"]))
        startup_trust.register_launch(
            db,
            sid,
            name,
            binding,
            current_member["last_read_seq"] if current_member else 0,
            current_member["last_post_seq"] if current_member else 0,
        )
        if resume:
            db.execute("""UPDATE deliveries SET state='queued',changed=?
                        WHERE swarm_id=? AND recipient=? AND state!='acked'""", (time.time(),sid,name))
            insert_post(db,sid,"coordinator","请核对既有交接、未确认投递与任务状态后继续。","brief",[name])
        journal.settle(db,op)
        journal.event(db,sid,"started",name,agent+" · "+a["specialty"])
        db.commit()
        reg.audit(sid,name,"已核对父级，等候首条消息确认。")
        return {"member":name,"state":"starting","branch":branch,"specialty":a["specialty"],
                "cli_permissions":"role" if agent=="pi" else reg.cli_permissions}
    except Exception:
        db.execute("UPDATE members SET lifecycle='stopped',delivery_error='启动未确认' WHERE swarm_id=? AND name=?",
                   (sid,name))
        pause(db,sid,"成员启动未确认，先核对原终端和工作区")
        reg.audit(sid,name,"启动未确认，暂停重派。")
        raise


def take_over(db, reg, sw, members):
    t = core.current()
    core.check_controller(reg, t, sw)
    sid = sw["swarm_id"]
    active = core.live(sw, members)
    require(sw["status"] in ("active", "paused") and sw["dispatcher"] not in active, "已有调度器或任务已结束")
    require(sw["review_status"] != "exhausted", "返工上限已达到")
    require(sw["coordinator_address"] not in active or sw["coordinator_address"] == core.key(t), "原主控仍在线")
    different = sw["coordinator_address"] != core.key(t)
    if different:
        require(not active, "仍有旧终端，请人工核对")
    db.execute("UPDATE swarms SET coordinator_address=?,space_id=?,status='active',reason='' WHERE swarm_id=?",
               (core.key(t), digest(t["address"]), sid))
    db.execute("""UPDATE members SET terminal_address=?,agent_key=?,agent_label=?,parked_turn=NULL
                  WHERE name='coordinator' AND swarm_id=?""", (core.key(t),core.app(t),core.app(t),sid))
    for m in members:
        if m["role"] != "coordinator" and m["lifecycle"]!="killed" and m["terminal_address"] not in active:
            db.execute("UPDATE members SET lifecycle='stopped' WHERE swarm_id=? AND name=?", (sid,m["name"]))
    db.commit()
    bind_dispatcher(db, sid, reg, t)
    return {"status": "active", "next": "先读 board，再用 revive 恢复已停止成员"}


def submissions(db,sw,root):
    sid = sw["swarm_id"]
    ns = members.namespace(db,sid)
    a = journal.run(db,sid)["attempt"]
    rows = db.execute("""SELECT m.*,a.writes,a.task_id FROM members m JOIN assignments a
           ON a.sid=m.swarm_id AND a.name=m.name WHERE a.sid=? AND attempt=? AND m.role='worker'
           AND a.id=(SELECT max(b.id) FROM assignments b WHERE b.sid=a.sid AND b.attempt=a.attempt
                      AND b.task_id=a.task_id)""",(sid,a)).fetchall()
    require(rows and all(m["submitted"] for m in rows),"仍有任务未交付，请检查交接和当前负责人")
    heads = {m["name"]:m["submitted"] for m in rows if sw["mode"]!="code" or m["writes"]}
    require(heads,"代码任务需要实现者提交")
    if sw["mode"]=="code":
        for name,head in heads.items():
            require(gitflow.submit(root,storage(),ns,name,sw["base_sha"])==head,"成员变更已更新，请重新交付和验收")
    return heads


def publish(db,reg,sw,ws):
    sid = sw["swarm_id"]
    ns = members.namespace(db,sid)
    if not reg.memory or sw["mode"]!="code":
        return sw["candidate_sha"]
    require(gitflow.check_candidate(ws.root,storage(),ns,sw["candidate_sha"]),"候选已变化")
    cwd = gitflow.validate(ws.root,storage(),ns,"candidate")
    head = knowledge.publish(db,sw,ws,cwd)
    if head!=sw["candidate_sha"]:
        db.execute("UPDATE swarms SET candidate_sha=?,review_status='review' WHERE swarm_id=?",(head,sid))
        insert_post(db,sid,"system","已写入项目知识，请按新版本验收 "+head,"decision",["verifier","coordinator"])
    return head


def review_step(db,sid,post,status):
    # Only backend transitions count in replay. A free-form handoff post isn't a submission.
    db.execute("INSERT INTO review_steps(sid,attempt,seq,status) VALUES(?,?,?,?)",
               (sid,journal.run(db,sid)["attempt"],post["seq"],status))


def decide(db, sw, reg, args, role):
    """Close or return the exact submission reviewed by the bound controller."""
    sid = sw["swarm_id"]
    require(role=="coordinator" and sw["mode"]=="research" and workflow(db,sid)=="dispatch",
            "仅单人只读派发可由原主控复核，团队须独立验收")
    require(sw["review_status"]=="awaiting_controller" and args.sha==sw["candidate_sha"],
            "请读取最新的待复核交付")
    evidence = note(args.evidence)
    db.execute("BEGIN IMMEDIATE")
    require(not db.execute("SELECT 1 FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone(),
            "仍有待核实操作")
    require(not db.execute("SELECT 1 FROM deliveries WHERE swarm_id=? AND state!='acked'",(sid,)).fetchone(),
            "请先核实并确认所有未读消息")
    workers = [m for m in roster(db,sid) if m["role"]=="worker" and m["lifecycle"]!="killed"]
    require(len(workers)==1 and workers[0]["submitted"]==args.sha,"原交付已变化")
    worker = workers[0]["name"]
    passed = args.result=="pass"
    attempts = sw["rounds"] + int(not passed)
    exhausted = attempts > reg.max_review_rounds
    outcome = "accepted" if passed else ("exhausted" if exhausted else "rework")
    result = "主控复核通过" if passed else "主控退回"
    journal.event(db,sid,"controller_review","coordinator",result+" · "+args.sha)
    db.execute("UPDATE swarms SET review_status=?, rounds=? WHERE swarm_id=?", (outcome,attempts,sid))
    if passed:
        post = insert_post(db,sid,"coordinator",evidence,"done",notify=False)
        review_step(db,sid,post,"done")
        db.execute("UPDATE swarms SET status='completed' WHERE swarm_id=?",(sid,))
        db.execute("""UPDATE tasks SET status='done',completed_seq=?,updated_at=?
                      WHERE swarm_id=? AND member_name=? AND status='awaiting_controller'""",
                   (post["seq"],time.time(),sid,worker))
        journal.reflect(db,sid,"close",f"主控复核通过，返工 {attempts} 轮。"+evidence[:1400])
        journal.checkpoint(db,query(db,sid),"coordinator","主控复核通过")
    else:
        db.execute("UPDATE members SET submitted='' WHERE swarm_id=? AND name=?",(sid,worker))
        db.execute("UPDATE swarms SET candidate_sha='' WHERE swarm_id=?",(sid,))
        db.execute("""UPDATE tasks SET status=?,completed_seq=0,updated_at=? WHERE swarm_id=?
                      AND member_name=?""",("blocked" if exhausted else "in_progress",time.time(),sid,worker))
        post = insert_post(db,sid,"coordinator",evidence,"decision",[worker],notify=not exhausted)
        review_step(db,sid,post,"blocked" if exhausted else "in_progress")
        eid = journal.event(db,sid,"rework","coordinator",evidence)
        journal.reflect(db,sid,"rework",evidence,evidence=eid)
        if exhausted:
            pause(db,sid,"返工次数已达上限，等待人工决定")
    db.commit()
    for member in roster(db,sid):
        reg.audit(sid,member["name"],f"{result}，交付版本 {args.sha[:12]}。详情见看板。")
    return dict(swarm_id=sid,status=query(db,sid)["status"],review_status=outcome)


def review_action(db, sw, ws, reg, args, name, role):
    sid, root = sw["swarm_id"], str(ws.root)
    mode = sw["mode"]
    ns = members.namespace(db,sid)
    cmd = args.command
    candidate = sw["candidate_sha"]
    require(sw["review_status"] != "exhausted", "返工次数已达上限，请人工处理")
    if cmd=="decide":
        return decide(db,sw,reg,args,role)
    single = workflow(db,sid)=="dispatch"
    require(not single or cmd=="submit","单人派发提交后由主控通过 decide 复核")
    if cmd == "submit":
        require(role == "worker", "仅执行者可以提交交付")
        summary = note(args.summary)
        a = journal.assignment(db,sid,name)
        if single:
            require(sw["mode"]=="research" and a and not a["writes"],"单人派发只接受只读交付")
            require(not db.execute("""SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                                      AND state!='acked'""",(sid,name)).fetchone(),"请先确认未读任务")
            post = insert_post(db,sid,name,summary,"handoff",["coordinator"])
            review_step(db,sid,post,"awaiting_controller")
            version = digest(json.dumps([sid,post["seq"],name,summary]))
            db.execute("UPDATE members SET submitted=? WHERE swarm_id=? AND name=?", (version,sid,name))
            db.execute("""UPDATE swarms SET candidate_sha=?,review_status='awaiting_controller'
                          WHERE swarm_id=?""",(version,sid))
            db.execute("""UPDATE tasks SET status='awaiting_controller',completed_seq=0,updated_at=?
                          WHERE swarm_id=? AND task_id=?""",(time.time(),sid,a["task_id"]))
            journal.event(db,sid,"artifact",name,version)
            journal.checkpoint(db,query(db,sid),name,"待主控复核")
            return dict(**post,candidate_sha=version)
        head = gitflow.submit(root,storage(),ns,name,sw["base_sha"]) if a["writes"] else digest(summary)
        db.execute("UPDATE tasks SET status='done' WHERE swarm_id=? AND task_id=?",(sid,a["task_id"]))
        journal.event(db,sid,"artifact",name,head)
        db.execute("UPDATE members SET submitted=? WHERE swarm_id=? AND name=?", (head,sid,name))
        if a["writes"] or mode=="research" or not candidate:
            db.execute("UPDATE swarms SET review_status='pending' WHERE swarm_id=?", (sid,))
        return insert_post(db, sid, name, summary, "handoff", ["coordinator"])
    heads = submissions(db, sw, root)
    if cmd == "integrate":
        require(role == "coordinator", "需要主控执行集成")
        require(sw["review_status"] == "pending", "请等待交付或当前验收")
        intent = journal.intent(db,sid,"integrate",name)
        try:
            if mode == "code" and candidate and not gitflow.check_candidate(root, storage(), ns, candidate):
                raise gitflow.GitError("已登记的候选分支发生变化，请人工核查")
            candidate = (gitflow.integrate(root, storage(), ns, sw["base_sha"], heads)
                         if mode == "code" else digest(json.dumps(heads, sort_keys=True)))
        except gitflow.GitError:
            pause(db, sid, "集成失败，请先检查候选分支及冲突")
            raise
        db.execute("UPDATE swarms SET candidate_sha=?,review_status='review' WHERE swarm_id=?", (candidate,sid))
        candidate = publish(db,reg,query(db,sid),ws)
        journal.settle(db,intent)
        journal.checkpoint(db,query(db,sid),name,"集成候选")
        insert_post(db, sid, name, "候选已生成 " + candidate, "decision", ["verifier"])
        return {"candidate_sha": candidate, "branch": f"swarm/{ns}/candidate" if mode == "code" else ""}
    require(candidate and args.sha == candidate, "版本已变化，请针对最新候选验收")
    if mode == "code":
        require(gitflow.baseline(root) == sw["base_sha"], "原项目基线已变化，暂停验收")
        require(gitflow.check_candidate(root, storage(), ns, candidate), "候选已变化或存在未提交修改")
    if cmd == "verify":
        require(role == "verifier" and sw["review_status"] == "review", "需要独立验证者验证最新候选")
        evidence = note(args.evidence)
        passed = args.result == "pass"
        attempts = sw["rounds"] + int(not passed)
        outcome = "passed" if passed else "rework"
        targets = ["coordinator"]
        if passed:
            require(not db.execute("SELECT 1 FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone(),
                    "仍有未核实操作")
            require(not db.execute("SELECT 1 FROM memories WHERE source=? AND status='recheck'",(sid,)).fetchone(),
                    "返工后请重新确认知识")
            if mode=="code":
                members.require_checks(db,reg,sw,ws)
        else:
            db.execute("UPDATE memories SET status='recheck' WHERE source=? AND status='staged'",(sid,))
            require(args.worker in heads, "请指定返工负责人")
            event = journal.event(db,sid,"rework",name,evidence)
            journal.reflect(db,sid,"rework","验收未通过，需复现问题并补充检查。"+evidence,evidence=event)
            db.execute("UPDATE tasks SET status='in_progress' WHERE swarm_id=? AND member_name=?",(sid,args.worker))
            if attempts > reg.max_review_rounds:
                outcome = "exhausted"
            else:
                targets.append(args.worker)
                db.execute("UPDATE members SET submitted='' WHERE swarm_id=? AND name=?", (sid,args.worker))
        db.execute("UPDATE swarms SET review_status=?,rounds=? WHERE swarm_id=?", (outcome,attempts,sid))
        post = insert_post(db, sid, name, f"{args.result} {candidate} · {evidence}", "verification", targets)
        if outcome == "exhausted":
            pause(db, sid, "返工次数已达上限，等待人工决定")
        return post
    require(role == "coordinator" and sw["review_status"] == "passed", "尚未通过独立验证")
    db.execute("UPDATE swarms SET status='completed' WHERE swarm_id=?", (sid,))
    result = insert_post(db,sid,name,args.summary,"done")
    journal.reflect(db,sid,"close",f"独立验收通过，返工 {sw['rounds']} 轮。"+note(args.summary))
    knowledge.finalize(db,sid)
    if reg.memory:
        knowledge.distill(db,sw)
    db.commit()
    for m in roster(db, sid):
        reg.audit(sid, m["name"], f"独立验证已通过，交付版本 {candidate[:12]}，保留工作区。")
    return result



def command(reg, args):
    cmd = args.command
    if cmd=="pi-rpc":
        require(re.fullmatch(r"(sw-[0-9a-f]{8}|night-[0-9a-f]{12})",args.swarm),"无效协作编号")
        return members.bridge(reg,args)
    if cmd=="roles":
        return reg.roles
    if cmd=="review":
        return nightly.service(reg,args.action)
    if cmd=="doctor":
        import subprocess
        probe = False
        try:
            argv = members.pi_program("probe","probe")[:2]
            p = subprocess.run([*argv,"--probe"],capture_output=True,timeout=15,creationflags=core.HIDDEN)
            probe = p.returncode==0 and json.loads(p.stdout).get("ok") is True
        except (OSError,ValueError,Refused,subprocess.TimeoutExpired):
            pass
        return dict(version="0.1.0-rc.3",core=bool(core.HC),pi_sdk=probe,pi_enabled="pi" in reg.agents,
                    recycle=reg.recycle,
                    pi_request_limit=reg.pi_limit,
                    review=reg.nightly,roles=len(reg.roles),memory=reg.memory)
    if cmd == "workspaces":
        if os.environ.get("HC_TERMINAL_ID"):
            require(not core.current().get("labels",{}).get("hm.swarm"),"成员不可枚举工作区")
        return {"workspaces": reg.list(), "limits": [reg.max_workers, reg.max_verifiers, reg.max_review_rounds],
                "agents": reg.agents, "cli_permissions":reg.cli_permissions,
                "isolate_codex_sessions": bool(getattr(reg, "isolate_codex_sessions", False)),
                "auto_trust_worktrees": bool(getattr(reg, "auto_trust_worktrees", False))}
    if cmd == "root-plan":
        return core.root_plan(reg)
    if cmd == "agents":
        return {"agents": reg.agents}
    if cmd == "init":
        return begin(reg, args)
    if cmd == "dispatch":
        return dispatch(reg,args)
    if cmd == "snapshot":
        return snapshot(reg, args.swarm)
    sid = args.swarm
    require(re.fullmatch(r"sw-[a-f0-9]{8}",sid), "Swarm ID 无效")
    if cmd == "daemon":
        from dispatcher import serve
        return serve(sid)
    if cmd == "reap":
        lock = exclusive(data_home()/"runtime"/f"{sid}.ops",wait=10) if args.apply else nullcontext()
        with lock, connect_db(read=not args.apply) as db:
            sw = query(db,sid)
            _,role,_ = actor(db,sw,args)
            require(role in ("user","coordinator"),"仅用户或主控可以回收成员")
            return recycle.sweep(db,Registry(),sw,roster(db,sid),name=args.name,
                                 apply=args.apply,ticket=args.ticket)
    if cmd in ("board","status","inbox","budget","trace") or cmd=="memory" and args.action=="search":
        with connect_db(read=True) as db:
            sw = query(db,sid)
            ws = project(reg, sw)
            name, _, _ = actor(db,sw,args)
            run = journal.run(db,sid)
            if cmd=="budget":
                return journal.budget(db,reg,sid)
            if cmd in ("trace","memory"):
                current = journal.assignment(db,sid,name)
                require(not current or reg.roles[current["specialty"]]["extends"] not in ("reflector","curator"),
                        "复盘席位请使用结构化 board")
            if cmd=="trace":
                return {"events":journal.history(db,sid,args.after,args.attempt),
                        "attempt":run["attempt"]}
            if cmd=="memory":
                require(reg.memory,"记忆已禁用")
                return {"items":knowledge.search(db,ws.identity,args.query)}
            seat = journal.assignment(db,sid,name)
            filtered = bool(seat and reg.roles[seat["specialty"]]["extends"] in ("reflector","curator"))
            unread = [dict(row) for row in db.execute("""SELECT p.seq,p.kind,p.sender,p.body,d.state
                  FROM deliveries d JOIN posts p USING(swarm_id,seq)
                  WHERE d.swarm_id=? AND recipient=? AND d.state!='acked' ORDER BY p.seq""", (sid, name))]
            result = {k:sw[k] for k in ("status","goal","workspace_id","mode","candidate_sha","review_status","reason")}
            result.update(workflow=workflow(db,sid),swarm_id=sid)
            unread = [p for p in unread if p["seq"]>run["after_seq"]]
            result.update(name=name,unread=unread,attempt=run["attempt"],budget=journal.budget(db,reg,sid))
            if seat:
                result.update(specialty=seat["specialty"],stage=seat["stage"],task_id=seat["task_id"],
                              instructions=reg.roles[seat["specialty"]])
            if filtered:
                result["unread"] = [dict(seq=p["seq"],kind=p["kind"]) for p in unread]
                result["goal"] = "仅依据下列结构化证据复盘和提炼建议"
                result["statistics"] = nightly.aggregate(db,ws.identity,2**62)
                result["evidence"] = [dict(x) for x in db.execute("""SELECT id,kind FROM events
                      WHERE sid=? ORDER BY id DESC LIMIT 50""",(sid,))]
                return result
            if cmd == "board":
                if reg.memory:
                    result["references"] = knowledge.search(db,ws.identity,sw["goal"])
                    result["reflections"] = [dict(r) for r in db.execute("""SELECT id,kind,summary,evidence FROM reflections
                         WHERE sid IN (SELECT sid FROM runs WHERE wid=?) ORDER BY id DESC LIMIT 6""",(ws.identity,))]
                    result["proposals"] = [m for m in knowledge.records(db,ws.identity,True,sid)
                        if m["status"] in ("pending","human","recheck")][:12]
                result["attempt_start"] = run["after_seq"]
                result["posts"] = [dict(p) for p in db.execute(
                    "SELECT seq,sender,kind,body FROM posts WHERE swarm_id=? AND seq>? ORDER BY seq", (sid,max(args.after,run["after_seq"])))]
            result["members"] = [{k:m[k] for k in ("name","role","agent_key","lifecycle","submitted","delivery_error")}
                                 for m in roster(db, sid)]
            return result
    with exclusive(data_home() / "runtime" / f"{sid}.ops", wait=10), connect_db() as db:
        sw = query(db,sid)
        if cmd == "cancel":
            # A revoked project must still be stoppable without accessing its directory.
            t = core.current()
            core.check_controller(reg,t)
            require(core.key(t) == sw["coordinator_address"] and sw["status"] in ("paused","active"),
                    "仅原主控可结束未完成的协作")
            db.execute("UPDATE swarms SET status='archived',reason='主控取消',updated_at=? WHERE swarm_id=?",
                       (time.time(),sid))
            journal.event(db,sid,"status","coordinator","archived")
            db.commit()
            for member in roster(db,sid):
                reg.audit(sid,member["name"],"主控已取消，空闲终端按策略回收，保留工作区，未标记验证通过。")
            return {"status":"archived"}
        ws = project(Registry(),sw)
        rows = roster(db,sid)
        if cmd == "takeover":
            journal.bind(db,sw,ws,reg)
            return take_over(db,reg,sw,rows)
        name, role, t = actor(db,sw,args)
        journal.bind(db,sw,ws,reg)
        if cmd in ("add","assign","revive") or (cmd=="set" and args.status=="active"):
            require(not db.execute("SELECT 1 FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone(),
                    "有未核实操作，请先核实原终端并 reconcile")
        if cmd=="reflect":
            require(sw["status"]!="archived","任务已归档")
            return journal.reflect(db,sid,"manual",args.summary,name)
        if cmd=="memory":
            require(reg.memory,"记忆已禁用")
            if args.action in ("propose","confirm"):
                require(sw["status"]=="active","只可在活跃任务中提议或验收")
            if args.action=="propose":
                require(args.title and args.body and args.evidence,"需提供标题、内容与证据事件编号")
            if args.action=="correct":
                require(args.body,"缺少修订内容")
            result = knowledge.handle(db,sw,ws,args,name,role)
            if args.action=="confirm" and sw["mode"]=="code":
                op = journal.intent(db,sid,"knowledge",name)
                result["candidate_sha"] = publish(db,reg,sw,ws)
                journal.settle(db,op)
            return result
        if cmd=="reconcile":
            require(role=="coordinator","需要原主控核实")
            op = db.execute("SELECT * FROM intents WHERE sid=? AND id=? AND state='pending'",
                            (sid,args.id)).fetchone()
            require(op,"没有待核实操作")
            if op["verb"]=="reap":
                recycle.reconcile(db,sw,op)
            else:
                require(sw["status"] in ("active","paused"),"协作已结束")
            journal.event(db,sid,"reconciled",name,f"#{args.id} · "+note(args.summary))
            journal.settle(db,args.id,"checked")
            return {"checked":True}
        if cmd in ("resume","fork","checkpoint","handoff","unblock"):
            require(role=="coordinator" and sw["status"] in ("active","paused"),"需要未结束的协作及主控")
            if cmd in ("resume","fork"):
                if cmd=="fork" and workflow(db,sid)=="dispatch":
                    require(sw["review_status"] not in ("awaiting_controller","exhausted"),
                            "请先处理待复核交付或返工上限，不能用分叉重置复核")
                upgrade_paused_dispatcher(db,sw,reg,rows)
                result = members.restore(db,sw,ws,rows,args,storage())
                if cmd=="fork" and workflow(db,sid)=="dispatch":
                    db.execute("UPDATE swarms SET rounds=? WHERE swarm_id=?",(sw["rounds"],sid))
                return result
            if cmd=="checkpoint":
                return journal.checkpoint(db,sw,name,note(args.summary))
            m = next((r for r in rows if r["name"]==args.name and r["role"]!="coordinator"),None)
            require(m,"未找到待交接成员")
            seat = journal.assignment(db,sid,m["name"])
            if cmd=="unblock":
                require(seat and seat["paused"] and journal.has_capacity(journal.budget(db,reg,sid)),
                        "请先人工调整 Pi 额度")
                db.execute("UPDATE assignments SET paused=0 WHERE id=?",(seat["id"],))
                db.execute("UPDATE members SET delivery_error='' WHERE swarm_id=? AND name=?",(sid,m["name"]))
                journal.event(db,sid,"resume",name,"Pi 额度恢复 · "+m["name"])
                return {"paused":False}
            require(workflow(db,sid)!="dispatch","单人派发需保留原席位，可用 revive 恢复")
            require(m["role"]=="worker" and seat,"只能交接执行席位")
            members.quiescent(db,sw,[m])
            seed = ""
            if sw["mode"]=="code" and m["branch"]:
                cwd = gitflow.validate(ws.root,storage(),members.namespace(db,sid),m["name"])
                gitflow.clean(cwd)
                seed = gitflow.git(cwd,"rev-parse","HEAD")
                if seat["writes"]:
                    db.execute("UPDATE assignments SET source=? WHERE id=?",(seed,seat["id"]))
            cp = journal.checkpoint(db,sw,name,note(args.summary),seed or None)
            members.release(db,sw,m,note(args.summary))
            return {**cp,"task":seat["task_id"]}
        if cmd=="hook":
            require(reg.hooks and core.app(t) in ("codex","agy"),"未启用原生钩子")
            data = json.loads(sys.stdin.buffer.read(1048576))
            require(isinstance(data,dict),"钩子格式无效")
            return members.tool(db,sid,name,{"tool":data.get("tool_name",data.get("toolName")),
                                              "ok":data.get("success")})
        if cmd=="check":
            require(sw["status"]=="active","任务已暂停")
            return members.check(db,reg,sw,ws,name,role,args,storage())

        if cmd == "diff":
            require(sw["mode"] == "code" and args.member in {m["name"] for m in rows if m["role"] != "coordinator"},
                    "没有可查看的成员差异")
            member = "candidate" if args.member == "verifier" else args.member
            return gitflow.diff(str(ws.root),storage(),members.namespace(db,sid),member,sw["base_sha"])
        # Allow an in-flight recipient to finish acknowledging its last delivery
        # after cancellation. No new work or dispatch is authorized here.
        require(sw["status"] in ("active", "paused") or cmd in ("ack","park"), "协作已结束")
        if cmd == "set":
            require(role in ("coordinator","user"), "仅主控或用户可以暂停和继续")
            require(args.status == "paused" or sw["review_status"] != "exhausted", "返工上限已达到")
            if args.status=="active":
                require(sw["dispatcher"],"调度器未绑定，请先核对现场并通过 takeover 接管")
                upgrade_paused_dispatcher(db,sw,reg,rows)
            db.execute("UPDATE swarms SET status=?,reason='',updated_at=? WHERE swarm_id=?", (args.status,time.time(),sid))
            journal.event(db,sid,"status",name,args.status)
            return {"status":args.status}
        if cmd == "ack":
            count = db.execute("""UPDATE deliveries SET state='acked',changed=?
                       WHERE swarm_id=? AND recipient=? AND seq<=? AND state!='acked'""",
                       (time.time(),sid,name,args.through)).rowcount
            require(db.execute("SELECT 1 FROM posts WHERE swarm_id=? AND seq=?", (sid,args.through)).fetchone(),
                    "消息编号不存在")
            db.execute("UPDATE members SET last_read_seq=max(last_read_seq,?),delivery_error='' WHERE swarm_id=? AND name=?",
                       (args.through,sid,name))
            if count and role!="coordinator":
                # A task may close before the member can explicitly park. Preserve
                # the acknowledged turn without authorizing another delivery.
                turn = t["turn"] + int(t["status"]["state"]=="working")
                db.execute("INSERT OR REPLACE INTO member_turns(binding,turn) VALUES(?,?)",(core.key(t),turn))
            return {"acknowledged":count}
        if cmd == "park":
            # The root turn counter increments on leaving working, after this tool returns.
            parked = t["turn"] + int(t["status"]["state"] == "working")
            db.execute("UPDATE members SET parked_turn=? WHERE swarm_id=? AND name=?", (parked,sid,name))
            return {"waiting":True}
        require(sw["status"] == "active", "Swarm 已暂停")
        if cmd in ("add","assign","revive"):
            require(role == "coordinator", "仅主控可以组队")
            if cmd in ("add","assign"):
                return add_member(db,reg,sw,ws,t,args)
            m = next((r for r in rows if r["name"] == args.name and r["role"] != "coordinator"), None)
            require(m and m["terminal_address"] not in core.live(sw,rows), "请先核实原终端已结束")
            require(not any(i.get("name") == f"{sid}-{args.name}"[:32] for i in core.hc("ls")["terminals"]),
                    "存在同名终端，请人工核实")
            members.valid(reg,m,journal.assignment(db,sid,m["name"]))
            argv = members.program(reg,sid,m["name"],m["agent_key"])
            return start_member(db,reg,sw,ws,t,m["name"],m["role"],m["agent_key"],argv,True)
        if cmd == "post":
            return insert_post(db,sid,name,args.body,args.kind,args.to)
        return review_action(db,sw,ws,reg,args,name,role)


def parser():
    root = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = root.add_subparsers(dest="command",required=True)

    def sub(name, group=True):
        p = commands.add_parser(name, allow_abbrev=False)
        if group:
            p.add_argument("--swarm",required=name != "snapshot")
        return p

    for name in ("agents","workspaces","doctor","roles","root-plan"):
        sub(name,False)
    p = sub("review",False)
    p.add_argument("action",choices=("start","status","preview","run"))
    p = sub("pi-rpc")
    p.add_argument("--op",required=True,choices=("config","tool","charge","board","finish"))
    p.add_argument("--name",required=True)
    for name in ("snapshot","daemon","status","inbox","park","integrate","takeover","cancel","hook","budget"):
        sub(name)
    p = sub("reap")
    p.add_argument("--name")
    p.add_argument("--apply",action="store_true")
    p.add_argument("--ticket")
    p = sub("trace")
    p.add_argument("--after",type=int,default=0)
    p.add_argument("--attempt",type=int)
    for name in ("handoff","checkpoint","reflect","reconcile"):
        p = sub(name)
        p.add_argument("--summary",required=True)
        if name=="handoff":
            p.add_argument("--name",required=True)
        if name=="reconcile":
            p.add_argument("--id",required=True,type=int)
    sub("unblock").add_argument("--name",required=True)
    sub("check").add_argument("--key",required=True)
    for name in ("fork","resume"):
        sub(name).add_argument("--id",required=True,type=int)
    p = sub("memory")
    p.add_argument("action",choices=("search","propose","confirm","approve","forget","correct"))
    p.add_argument("--query",default="")
    p.add_argument("--id",type=int)
    p.add_argument("--body")
    p.add_argument("--title")
    p.add_argument("--evidence",type=int)
    p.add_argument("--kind",choices=knowledge.KINDS,default="lesson")
    p = sub("init", False)
    p.add_argument("--bind-self", action="store_true", required=True)
    p.add_argument("--workspace-id", help="已登记的项目别名，独立模式默认使用当前项目")
    p.add_argument("--goal",required=True)
    p.add_argument("--title")
    p.add_argument("--mode",choices=("research","code"),default="research")
    p = sub("dispatch", False)
    p.add_argument("--bind-self",action="store_true",required=True)
    p.add_argument("--request-id",required=True)
    p.add_argument("--workspace-id", help="已登记的项目别名，独立模式默认使用当前项目")
    p.add_argument("--agent",required=True,choices=roles.AGENTS)
    p.add_argument("--name",default="worker")
    p.add_argument("--specialty",default="researcher")
    p.add_argument("--goal",required=True)
    p.add_argument("--title")
    p.add_argument("--brief")
    p.set_defaults(role="worker",stage=None,task=None)
    p = sub("decide")
    p.add_argument("--sha",required=True)
    p.add_argument("--result",choices=("pass","fail"),required=True)
    p.add_argument("--evidence",required=True)
    for name in ("add","assign"):
        p = sub(name)
        p.add_argument("--name",required=True)
        p.add_argument("--agent",required=True,choices=roles.AGENTS)
        p.add_argument("--role",choices=("worker","verifier"),default="worker")
        p.add_argument("--specialty")
        p.add_argument("--stage")
        p.add_argument("--task")
        p.add_argument("--brief",required=True)
    sub("revive").add_argument("--name",required=True)
    sub("board").add_argument("--after",type=int,default=0)
    sub("diff").add_argument("--member", required=True)
    sub("ack").add_argument("--through",type=int,required=True)
    sub("set").add_argument("--status",choices=("active","paused"),required=True)
    p = sub("post")
    p.add_argument("--from",dest="sender")
    p.add_argument("--to",action="append",default=[])
    p.add_argument("--kind",choices=("post","question","context","decision","progress","handoff","blocked"),default="post")
    p.add_argument("--body",required=True)
    sub("submit").add_argument("--summary",required=True)
    p = sub("verify")
    p.add_argument("--sha",required=True)
    p.add_argument("--result",choices=("pass","fail"),required=True)
    p.add_argument("--worker")
    p.add_argument("--evidence",required=True)
    p = sub("complete")
    p.add_argument("--sha",required=True)
    p.add_argument("--summary",required=True)
    return root


def main():
    if sys.stdout.encoding.lower() != "utf-8":
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        args = parser().parse_args()
        result = command(Registry(), args)
        print(json.dumps({"ok": True, "data": result}, ensure_ascii=False))
        return 0
    except Refused as exc:
        code, message = exc.code, str(exc)
    except gitflow.GitError as exc:
        code, message = "git", str(exc)
    except sqlite3.IntegrityError:
        code, message = "conflict", "主控已绑定活动群或成员冲突"
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        code, message = "unavailable", "本地状态或配置不可用，请核对权限及版本"
    print(json.dumps({"ok": False, "error": {"code":code,"message":message}}, ensure_ascii=False))
    return 1


if __name__ == "__main__":
    sys.exit(main())
