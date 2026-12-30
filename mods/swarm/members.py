"""Member capabilities and authenticated CLI / SDK bridge."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from board import connect_db, data_home, note
import codex_session
import gitflow
import journal
import knowledge
import nightly
from registry import require, Refused, same_location
import roles
import terminals as core


def namespace(db,sid):
    attempt = journal.run(db,sid)["attempt"]
    return sid if attempt==1 else sid+"-a"+str(attempt)


def pi_program(sid,name):
    node = shutil.which("node")
    script = core.SCRIPT.with_name("pi-host.mjs")
    require(node and script.is_file(),"缺少 Node 或 Pi 适配器")
    return [node,str(script),sys.executable,str(core.SCRIPT),sid,name]


def program(reg,sid,name,agent):
    require(agent in reg.agents,"引擎未获授权")
    if agent=="pi":
        return pi_program(sid,name)
    argv = core.program(agent,reg.cli_permissions)
    return codex_session.member_program(reg,argv) if agent=="codex" else argv


def valid(reg,m,a):
    require(m["agent_key"] in reg.agents,"引擎授权已撤销")
    if a:
        require(reg.roles.get(a["specialty"])==json.loads(a["spec"]), "角色配置已变化，请重新分配")


def bridge(reg,args):
    import swarm
    data = json.loads(sys.stdin.buffer.read(65536))
    require(isinstance(data,dict),"无效 Pi 数据")
    if args.swarm.startswith("night-"):
        return nightly.rpc(reg,args,data)
    require(re.fullmatch(r"sw-[0-9a-f]{8}",args.swarm),"无效 Swarm ID")
    sid = args.swarm
    with core.exclusive(data_home()/"runtime"/f"{sid}.ops",wait=10), connect_db() as db:
        sw = swarm.query(db,sid)
        ws = swarm.project(reg,sw)
        # The SDK asks for its configuration before reporting interactive status.
        t = core.current()
        m = db.execute("""SELECT * FROM members WHERE swarm_id=? AND name=? AND agent_key='pi'
                AND lifecycle='active' AND terminal_address=?""",(sid,args.name,core.key(t))).fetchone()
        a = journal.assignment(db,sid,args.name)
        require(m and a and a["binding"]==core.key(t) and t["labels"].get("hm.swarm")==sid
                and t["labels"].get("hm.member")==args.name
                and core.key(core.hc("get",t["parent"]))==sw["coordinator_address"],"Pi 终端未绑定")
        valid(reg,m,a)
        require(sw["status"]=="active","任务暂停或已结束")
        if args.op=="config":
            require(not a["paused"],"Pi 额度已暂停")
            return dict(tools=roles.tools(reg,a["specialty"],sw["mode"]),nightly=False,role=a["specialty"],
                        prompt="",**reg.pi_model)
        if args.op=="charge":
            return journal.charge(db,reg,sid,args.name)
        require(not a["paused"],"Pi 额度已暂停")
        if args.op=="tool":
            return tool(db,sid,args.name,data)
        require(args.op=="board","无效操作")
    # No arbitrary CLI construction: actions, fields and values are separately constrained.
    action = data.get("action")
    fields = {"board":["after"],"inbox":[],"park":[],"ack":["through"],"submit":["summary"],
              "verify":["sha","result","worker","evidence"],"post":["kind","body","to"],"reflect":["summary"],
              "propose":["kind","title","body","evidence"],"confirm":["id"],"check":["key"]}
    require(isinstance(action,str) and action in fields,"Pi 无此操作")
    argv = (["memory",action] if action in ("confirm","propose") else [action])+["--swarm",sid]
    for k in fields[action]:
        if k in data:
            require(type(data[k]) in (str,int),"工具参数错误")
            argv.append(f"--{k}={data[k]}")
    try:
        parsed = swarm.parser().parse_args(argv)
    except SystemExit:
        raise Refused("看板工具缺少必要参数")
    return swarm.command(reg,parsed)


def tool(db,sid,name,data):
    value = str(data.get("tool","")).lower()
    groups = {"read":"read","grep":"search","ls":"search","find":"search","edit":"edit",
              "write":"write","apply_patch":"edit","bash":"shell","powershell":"shell",
              "exec_command":"shell","run_command":"shell","swarm_board":"board","view_file":"read"}
    label = groups.get(value,"other")
    status = "ok" if data.get("ok") is True else "error" if data.get("ok") is False else "observed"
    return {"id":journal.event(db,sid,"tool",name,label+" · "+status)}


def check(db,reg,sw,ws,name,role,args,storage):
    sid = sw["swarm_id"]
    a = journal.assignment(db,sid,name)
    require(role=="verifier" and sw["mode"]=="code" and sw["review_status"]=="review"
            and "check" in roles.tools(reg,a["specialty"],sw["mode"]),"仅代码验证者可执行注册检查")
    checks = reg.projects.get(ws.id, {}).get("checks",{})
    require(isinstance(checks,dict) and args.key in checks and re.fullmatch("[a-z][a-z0-9_-]{0,31}",args.key),
            "检查未登记")
    argv = checks[args.key]
    require(isinstance(argv,list) and argv and all(isinstance(x,str) and x for x in argv),"检查必须为参数数组")
    ns = namespace(db,sid)
    cwd = gitflow.validate(ws.root,storage,ns,"candidate")
    require(gitflow.check_candidate(ws.root,storage,ns,sw["candidate_sha"]),"候选已变化")
    op = journal.intent(db,sid,"check",name)
    try:
        proc = subprocess.run(argv,cwd=cwd,shell=False,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL,timeout=120,creationflags=core.HIDDEN)
        status = "pass" if proc.returncode==0 else "fail"
    except (subprocess.TimeoutExpired,OSError):
        status = "blocked"
    if not gitflow.check_candidate(ws.root,storage,ns,sw["candidate_sha"]):
        status = "changed"
    journal.settle(db,op,status)
    eid = journal.event(db,sid,"check",name,f"{args.key} · {status} · {sw['candidate_sha']}")
    return dict(result=status,evidence=eid,sha=sw["candidate_sha"])


def quiescent(db,sw,members):
    live = core.live(sw,members)
    for m in members:
        if m["role"]=="coordinator" or m["lifecycle"]=="killed":
            continue
        term = live.get(m["terminal_address"])
        if term:
            state = (term.get("status") or {}).get("state")
            require(state=="idle" or state=="done" and m["parked_turn"]==term["turn"],"请先让成员 park 并结束当前轮次")
        require(not db.execute("""SELECT 1 FROM deliveries WHERE swarm_id=? AND recipient=?
                                 AND state IN ('sending','unconfirmed','sent')""",
                               (sw["swarm_id"],m["name"])).fetchone(),"有未核实送达的消息，请先核对并确认")


def release(db,sw,m,summary):
    sid,name=sw["swarm_id"],m["name"]
    a = journal.assignment(db,sid,name)
    require(a,"原席位已释放")
    db.execute("UPDATE assignments SET active=0 WHERE id=?",(a["id"],))
    db.execute("UPDATE members SET lifecycle='killed',killed_at=? WHERE swarm_id=? AND name=?",(time.time(),sid,name))
    db.execute("UPDATE tasks SET status=? WHERE swarm_id=? AND task_id=?",
               ("done" if m["submitted"] else "pending",sid,a["task_id"]))
    journal.event(db,sid,"handoff",name,summary,task=a["task_id"])


def restore(db,sw,ws,rows,args,storage):
    sid=sw["swarm_id"]
    cp = db.execute("SELECT * FROM checkpoints WHERE sid=? AND id=?",(sid,args.id)).fetchone()
    require(cp,"检查点不存在")
    run = journal.run(db,sid)
    require(not db.execute("SELECT 1 FROM intents WHERE sid=? AND state='pending'",(sid,)).fetchone(),
            "有待核实的外部操作")
    quiescent(db,sw,rows)
    state = json.loads(cp["payload"])
    if sw["mode"]=="code":
        require(gitflow.baseline(ws.root)==sw["base_sha"],"原项目基线已变化")
        gitflow.git(ws.root,"merge-base","--is-ancestor",sw["base_sha"],gitflow.commit(cp["sha"]))
        for m in rows:
            if m["role"]!="coordinator" and m["lifecycle"]=="active":
                target = "candidate" if m["role"]=="verifier" else m["name"]
                gitflow.clean(gitflow.validate(ws.root,storage,namespace(db,sid),target))
    if args.command=="resume":
        require(cp["attempt"]==run["attempt"] and sw["review_status"]!="exhausted","旧尝试只能分叉")
        require(cp["sha"]==(sw["candidate_sha"] or run["seed"]),"候选已变化，请先核对后分叉")
        if sw["mode"]=="code" and sw["candidate_sha"]:
            require(gitflow.check_candidate(ws.root,storage,namespace(db,sid),cp["sha"]),"候选已变化")
        if sw["mode"]=="code":
            for m in state["members"]:
                if (m["branch"] and m["submitted"] and not m["branch"].endswith("/candidate")
                        and journal.assignment(db,sid,m["name"]).get("writes")):
                    require(gitflow.submit(ws.root,storage,namespace(db,sid),m["name"],sw["base_sha"])==m["submitted"],
                            "交付版本已变化")
        db.execute("UPDATE swarms SET status='active',reason='' WHERE swarm_id=?",(sid,))
        journal.event(db,sid,"resume","coordinator",cp["summary"],cp["event_id"])
    else:
        for m in rows:
            if m["role"]!="coordinator" and m["lifecycle"]!="killed":
                release(db,sw,m,"原尝试已封存")
        cursor = db.execute("SELECT MAX(seq) FROM posts WHERE swarm_id=?",(sid,)).fetchone()[0]
        seed = gitflow.fork_seed(ws.root,sw["base_sha"],cp["sha"]) if sw["mode"]=="code" else ""
        db.execute("UPDATE runs SET attempt=attempt+1,seed=?,after_seq=? WHERE sid=?",(seed,cursor,sid))
        db.execute("UPDATE tasks SET status='archived' WHERE swarm_id=?",(sid,))
        db.execute("""UPDATE swarms SET candidate_sha='',review_status='pending',rounds=0,status='active',
                     reason='' WHERE swarm_id=?""",(sid,))
        db.execute("""UPDATE memories SET status='superseded' WHERE (sid=? OR source=?)
            AND status IN ('staged','recheck','pending','human')""",(sid,sid))
        journal.event(db,sid,"fork","coordinator",cp["summary"],cp["event_id"])
    return dict(attempt=journal.run(db,sid)["attempt"],checkpoint=cp["id"],summary=cp["summary"],state=state)


def require_checks(db,reg,sw,ws):
    checks = reg.projects.get(ws.id, {}).get("checks",{})
    require(isinstance(checks,dict),"注册检查配置无效")
    run = journal.run(db,sw["swarm_id"])
    latest = {}
    for e in db.execute("""SELECT summary FROM events WHERE sid=? AND attempt=? AND kind='check'
                       ORDER BY id""",(sw["swarm_id"],run["attempt"])):
        key,result,sha = e[0].split(" · ")
        if sha==sw["candidate_sha"]:
            latest[key] = result
    require(all(latest.get(key)=="pass" for key in checks),"须在当前候选完成全部注册检查并通过")
