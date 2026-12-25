#!/usr/bin/env python3
"""Herdr Swarm for Windows, macOS and Linux. Shared JSON CLI for the GPUI mod and agents."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

from board import (connect_db, data_home, insert_post, note, serialize_swarm_detail,
                   validate_member_name)
import gitflow
from registry import Registry, Refused, digest, require, local_path
import terminals as core
from terminals import exclusive


def storage():
    return str(local_path(Path.home() / ".herdr/worktrees/homeManager-swarm"))


def query(db, sid):
    row = db.execute("SELECT * FROM swarms WHERE swarm_id=?", (sid,)).fetchone()
    require(row, "找不到指定 Swarm")
    return row


def roster(db, sid):
    return db.execute("SELECT * FROM members WHERE swarm_id=? ORDER BY created_at", (sid,)).fetchall()


def project(reg, sw):
    return reg.resolve(sw["workspace_id"], sw["mode"], sw["fingerprint"])


def controller(db, sid, reg, workspace, mode, goal, title, t, base):
    identity = core.key(t)
    agent = core.app(t)
    db.execute("BEGIN IMMEDIATE")
    now = time.time()
    db.execute("""INSERT INTO swarms(swarm_id,workspace_id,fingerprint,mode,base_sha,space_id,
                  title,goal,coordinator_address,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
               (sid, workspace.id, workspace.fingerprint, mode, base, digest(t["address"]),
                title, goal, identity, now, now))
    db.execute("""INSERT INTO members(swarm_id,name,role,agent_key,agent_label,terminal_address,created_at)
                  VALUES(?,'coordinator','coordinator',?,?,?,?)""", (sid, agent, agent, identity, now))
    insert_post(db, sid, "coordinator", goal, "brief")
    db.commit()


def begin(reg, args):
    t = core.current()
    core.check_controller(reg, t)
    ws = reg.resolve(args.workspace_id, args.mode)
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
    db.execute("UPDATE swarms SET status='paused',reason=? WHERE swarm_id=? AND status='active'", (reason, sid))
    db.commit()


def bind_dispatcher(db, sid, reg, t):
    daemon = core.start_dispatcher(t, sid, reg.hub)
    db.execute("UPDATE swarms SET dispatcher=? WHERE swarm_id=?", (core.key(daemon), sid))
    db.commit()


def snapshot(reg, sid=None):
    output = {"workspaces": reg.list(), "swarms": [], "active": None, "activeSwarm": None,
              "members": [], "posts": [], "edges": [], "installed_agents": []}
    if not (data_home() / "homeManager.sqlite3").is_file():
        return output
    with connect_db(read=True) as db:
        allowed = {}
        for sw in db.execute("SELECT * FROM swarms WHERE status!='archived' ORDER BY updated_at DESC"):
            try:
                project(reg, sw)
            except (Refused, OSError):
                continue
            allowed[sw["swarm_id"]] = sw
            summary = {k: sw[k] for k in ("swarm_id","workspace_id","title","status","updated_at")}
            summary["swarmId"] = sw["swarm_id"]
            summary["post_count"] = db.execute("SELECT count(*) FROM posts WHERE swarm_id=?", (sw["swarm_id"],)).fetchone()[0]
            summary["member_count"] = len(roster(db, sw["swarm_id"]))
            output["swarms"].append(summary)
        if not sid:
            sid = next(iter(allowed), None)
        if sid:
            require(sid in allowed, "工作区不可用或授权已改变")
            sw = allowed[sid]
            live = core.live(sw, roster(db, sid))
            detail = serialize_swarm_detail(db, sw, live)
            detail["swarm"]["launch_permissions"] = reg.cli_permissions
            if sw["status"] == "active" and sw["dispatcher"] not in live:
                detail["swarm"].update(status="paused", reason="调度中断，请主控执行接管")
            output.update(active=detail, **{k: detail[k] for k in ("activeSwarm","members","posts","edges")})
    return output


def actor(db, sw, args):
    # GUI exec has no HC_TERMINAL_ID. Agent commands must match the actual terminal binding.
    if not os.environ.get("HC_TERMINAL_ID") and args.command in ("diff", "set", "post"):
        require(args.command != "post" or args.sender == "user", "无法确认发帖人")
        return "user", "user", None
    t = core.current()
    m = db.execute("SELECT * FROM members WHERE swarm_id=? AND terminal_address=? AND lifecycle='active'",
                   (sw["swarm_id"], core.key(t))).fetchone()
    require(m and core.app(t) == m["agent_key"], "终端未绑定此群")
    if m["role"] == "coordinator":
        core.check_controller(Registry(), t)
        require(core.key(t) == sw["coordinator_address"], "主控绑定已改变")
    else:
        require(t["labels"].get("hm.swarm") == sw["swarm_id"] and t["labels"].get("hm.member") == m["name"]
                and core.key(core.hc("get", t["parent"])) == sw["coordinator_address"], "成员父级不匹配")
    require(not getattr(args, "sender", None) or args.sender == m["name"], "发帖人不匹配")
    return m["name"], m["role"], t


def add_member(db, reg, sw, ws, parent, args):
    sid = sw["swarm_id"]
    name = validate_member_name(args.name)
    role = args.role
    require(args.agent in reg.agents, "引擎不在授权范围")
    require((name == "verifier") == (role == "verifier"), "验证者固定使用 verifier 名称")
    require(sw["review_status"] not in ("passed", "exhausted"), "本轮验收已结束")
    argv = core.program(args.agent, reg.cli_permissions)
    brief = note(args.brief)
    db.execute("BEGIN IMMEDIATE")
    members = roster(db, sid)
    require(not any(m["name"] == name for m in members), "名称已占用，恢复请用 revive")
    cap = reg.max_workers if role == "worker" else reg.max_verifiers
    require(sum(m["role"] == role for m in members) < cap, "超过本轮成员上限")
    if role == "verifier" and sw["mode"] == "code":
        require(sw["candidate_sha"], "请先集成候选分支")
    if role == "worker":
        require(not sw["candidate_sha"], "已有候选版本，不能追加新执行者")
    db.execute("""INSERT INTO members(swarm_id,name,role,agent_key,agent_label,brief,lifecycle,
                workspace_mode,created_at) VALUES(?,?,?,?,?,?,'starting',?,?)""",
               (sid,name,role,args.agent,args.agent,brief,"worktree" if sw["mode"] == "code" else "inherit",time.time()))
    insert_post(db, sid, "coordinator", brief, "brief", [name])
    db.commit()
    return start_member(db, reg, sw, ws, parent, name, role, args.agent, argv)


def start_member(db, reg, sw, ws, parent, name, role, agent, argv, resume=False):
    sid = sw["swarm_id"]
    branch = ""
    cwd = str(ws.root)
    try:
        if sw["mode"] == "code":
            target = "candidate" if role == "verifier" else name
            existing = gitflow.target(storage(),sid,target)[0].exists()
            if (resume and existing) or role == "verifier":
                cwd = gitflow.validate(str(ws.root), storage(), sid, target)
                branch = f"swarm/{sid}/{target}"
            else:
                require(not resume or not next(m for m in roster(db,sid) if m["name"] == name)["branch"],
                        "原工作树丢失，请先人工核查")
                cwd, branch = gitflow.prepare(str(ws.root), storage(), sid, name, sw["base_sha"])
        project(Registry(), sw)
        child = core.launch(parent, sid, name, cwd, argv)
        # Store only the selected permission switches, never the executable path or raw command.
        flags = core.permission_flags(agent, reg.cli_permissions)
        db.execute("""UPDATE members SET terminal_address=?,branch=?,argv_json=?,lifecycle='active',
                    parked_turn=NULL,delivery_error='' WHERE swarm_id=? AND name=?""",
                   (core.key(child), branch, json.dumps(flags), sid, name))
        if resume:
            # Only an explicit revive after the previous terminal has exited may
            # wake a replacement. Retain all unread messages for reconciliation.
            db.execute("""UPDATE deliveries SET state='queued',changed=?
                        WHERE swarm_id=? AND recipient=? AND state!='acked'""", (time.time(),sid,name))
            insert_post(db, sid, "coordinator", "请核对既有交接、未确认投递与任务状态后继续。", "brief", [name])
        db.commit()
        reg.audit(sid, name, "已核对父级，等候首条消息确认。")
        return {"member": name, "state": "starting", "branch": branch, "cli_permissions":reg.cli_permissions}
    except Exception:
        db.execute("UPDATE members SET lifecycle='stopped',delivery_error='启动未确认' WHERE swarm_id=? AND name=?",
                   (sid, name))
        pause(db, sid, "成员启动未确认，先核对原终端和工作区")
        reg.audit(sid, name, "启动未确认，暂停重派。")
        raise


def take_over(db, reg, sw, members):
    t = core.current()
    core.check_controller(reg, t)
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
        if m["role"] != "coordinator" and m["terminal_address"] not in active:
            db.execute("UPDATE members SET lifecycle='stopped' WHERE swarm_id=? AND name=?", (sid,m["name"]))
    db.commit()
    bind_dispatcher(db, sid, reg, t)
    return {"status": "active", "next": "先读 board，再用 revive 恢复已停止成员"}


def submissions(db, sw, root):
    rows = [m for m in roster(db, sw["swarm_id"]) if m["role"] == "worker"]
    require(rows and all(m["submitted"] for m in rows), "仍有成员未交付")
    heads = {m["name"]: m["submitted"] for m in rows}
    if sw["mode"] == "code":
        for name, head in heads.items():
            require(gitflow.submit(root, storage(), sw["swarm_id"],name,sw["base_sha"]) == head,
                    "成员变更已更新，请重新交付和验收")
    return heads


def review_action(db, sw, ws, reg, args, name, role):
    sid, root = sw["swarm_id"], str(ws.root)
    mode = sw["mode"]
    cmd = args.command
    candidate = sw["candidate_sha"]
    require(sw["review_status"] != "exhausted", "返工次数已达上限，请人工处理")
    if cmd == "submit":
        require(role == "worker", "仅执行者可以提交交付")
        summary = note(args.summary)
        head = gitflow.submit(root, storage(), sid, name, sw["base_sha"]) if mode == "code" else digest(summary)
        db.execute("UPDATE members SET submitted=? WHERE swarm_id=? AND name=?", (head,sid,name))
        db.execute("UPDATE swarms SET review_status='pending' WHERE swarm_id=?", (sid,))
        return insert_post(db, sid, name, summary, "handoff", ["coordinator"])
    heads = submissions(db, sw, root)
    if cmd == "integrate":
        require(role == "coordinator", "需要主控执行集成")
        require(sw["review_status"] == "pending", "请等待交付或当前验收")
        try:
            if mode == "code" and candidate and not gitflow.check_candidate(root, storage(), sid, candidate):
                raise gitflow.GitError("已登记的候选分支发生变化，请人工核查")
            candidate = (gitflow.integrate(root, storage(), sid, sw["base_sha"], heads)
                         if mode == "code" else digest(json.dumps(heads, sort_keys=True)))
        except gitflow.GitError:
            pause(db, sid, "集成失败，请先检查候选分支及冲突")
            raise
        db.execute("UPDATE swarms SET candidate_sha=?,review_status='review' WHERE swarm_id=?", (candidate,sid))
        insert_post(db, sid, name, "候选已生成 " + candidate, "decision", ["verifier"])
        return {"candidate_sha": candidate, "branch": f"swarm/{sid}/candidate" if mode == "code" else ""}
    require(candidate and args.sha == candidate, "版本已变化，请针对最新候选验收")
    if mode == "code":
        require(gitflow.baseline(root) == sw["base_sha"], "原项目基线已变化，暂停验收")
        require(gitflow.check_candidate(root, storage(), sid, candidate), "候选已变化或存在未提交修改")
    if cmd == "verify":
        require(role == "verifier" and sw["review_status"] == "review", "需要独立验证者验证最新候选")
        evidence = note(args.evidence)
        passed = args.result == "pass"
        attempts = sw["rounds"] + int(not passed)
        outcome = "passed" if passed else "rework"
        targets = ["coordinator"]
        if not passed:
            require(args.worker in heads, "请指定返工负责人")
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
    result = insert_post(db, sid, name, args.summary, "done")
    db.commit()
    for m in roster(db, sid):
        reg.audit(sid, m["name"], f"独立验证已通过，交付版本 {candidate[:12]}，保留工作区。")
    return result



def command(reg, args):
    cmd = args.command
    if cmd == "workspaces":
        return {"workspaces": reg.list(), "limits": [reg.max_workers, reg.max_verifiers, reg.max_review_rounds],
                "agents": reg.agents, "cli_permissions":reg.cli_permissions}
    if cmd == "agents":
        return {"agents": reg.agents}
    if cmd == "init":
        return begin(reg, args)
    if cmd == "snapshot":
        return snapshot(reg, args.swarm)
    sid = args.swarm
    require(re.fullmatch(r"sw-[a-f0-9]{8}",sid), "Swarm ID 无效")
    if cmd == "daemon":
        from dispatcher import serve
        return serve(sid)
    if cmd in ("board", "status", "inbox"):
        with connect_db(read=True) as db:
            sw = query(db,sid)
            project(reg, sw)
            name, _, _ = actor(db, sw, args)
            unread = [dict(row) for row in db.execute("""SELECT p.seq,p.kind,p.sender,p.body,d.state
                  FROM deliveries d JOIN posts p USING(swarm_id,seq)
                  WHERE d.swarm_id=? AND recipient=? AND d.state!='acked' ORDER BY p.seq""", (sid, name))]
            result = {k:sw[k] for k in ("status","goal","workspace_id","mode","candidate_sha","review_status","reason")}
            result.update(name=name, unread=unread)
            if cmd == "board":
                result["posts"] = [dict(p) for p in db.execute(
                    "SELECT seq,sender,kind,body FROM posts WHERE swarm_id=? AND seq>? ORDER BY seq", (sid,args.after))]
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
            db.execute("UPDATE swarms SET status='archived',reason='主控取消' WHERE swarm_id=?", (sid,))
            db.commit()
            for member in roster(db,sid):
                reg.audit(sid,member["name"],"主控已取消，保留终端和工作区，未标记验证通过。")
            return {"status":"archived"}
        ws = project(Registry(),sw)
        rows = roster(db,sid)
        if cmd == "takeover":
            return take_over(db,reg,sw,rows)
        name, role, t = actor(db,sw,args)
        if cmd == "diff":
            require(sw["mode"] == "code" and args.member in {m["name"] for m in rows if m["role"] != "coordinator"},
                    "没有可查看的成员差异")
            member = "candidate" if args.member == "verifier" else args.member
            return gitflow.diff(str(ws.root),storage(),sid,member,sw["base_sha"])
        require(sw["status"] in ("active", "paused"), "协作已结束")
        if cmd == "set":
            require(role in ("coordinator","user"), "仅主控或用户可以暂停和继续")
            require(args.status == "paused" or sw["review_status"] != "exhausted", "返工上限已达到")
            db.execute("UPDATE swarms SET status=?,reason='' WHERE swarm_id=?", (args.status,sid))
            return {"status":args.status}
        if cmd == "ack":
            count = db.execute("""UPDATE deliveries SET state='acked',changed=?
                       WHERE swarm_id=? AND recipient=? AND seq<=? AND state!='acked'""",
                       (time.time(),sid,name,args.through)).rowcount
            require(db.execute("SELECT 1 FROM posts WHERE swarm_id=? AND seq=?", (sid,args.through)).fetchone(),
                    "消息编号不存在")
            db.execute("UPDATE members SET last_read_seq=max(last_read_seq,?),delivery_error='' WHERE swarm_id=? AND name=?",
                       (args.through,sid,name))
            return {"acknowledged":count}
        if cmd == "park":
            # The root turn counter increments on leaving working, after this tool returns.
            parked = t["turn"] + int(t["status"]["state"] == "working")
            db.execute("UPDATE members SET parked_turn=? WHERE swarm_id=? AND name=?", (parked,sid,name))
            return {"waiting":True}
        require(sw["status"] == "active", "Swarm 已暂停")
        if cmd in ("add","revive"):
            require(role == "coordinator", "仅主控可以组队")
            if cmd == "add":
                return add_member(db,reg,sw,ws,t,args)
            m = next((r for r in rows if r["name"] == args.name and r["role"] != "coordinator"), None)
            require(m and m["terminal_address"] not in core.live(sw,rows), "请先核实原终端已结束")
            require(not any(i.get("name") == f"{sid}-{args.name}"[:32] for i in core.hc("ls")["terminals"]),
                    "存在同名终端，请人工核实")
            argv = core.program(m["agent_key"], reg.cli_permissions)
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

    for name in ("agents","workspaces"):
        sub(name, False)
    for name in ("snapshot","daemon","status","inbox","park","integrate","takeover","cancel"):
        sub(name)
    p = sub("init", False)
    p.add_argument("--bind-self", action="store_true", required=True)
    p.add_argument("--workspace-id",required=True)
    p.add_argument("--goal",required=True)
    p.add_argument("--title")
    p.add_argument("--mode",choices=("research","code"),default="research")
    p = sub("add")
    p.add_argument("--name",required=True)
    p.add_argument("--agent",required=True,choices=("codex","agy"))
    p.add_argument("--role",choices=("worker","verifier"),default="worker")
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
    except (OSError, sqlite3.Error, ValueError, KeyError):
        code, message = "unavailable", "本地状态或配置不可用，请核对权限及版本"
    print(json.dumps({"ok": False, "error": {"code":code,"message":message}}, ensure_ascii=False))
    return 1


if __name__ == "__main__":
    sys.exit(main())
