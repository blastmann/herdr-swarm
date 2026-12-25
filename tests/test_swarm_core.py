"""Exercise the actual controller, SQLite and Git. Only Herdr subprocesses are simulated."""
import concurrent.futures
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mods/swarm"))
import board
import dispatcher
import gitflow
import registry
from registry import Refused
import swarm
import terminals


class SwarmTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.hub = Path(self.tmp.name).resolve() / "控制 台"
        self.repo = self.hub.parent / "示例 项目"
        self.other = self.hub.parent / "项目乙"
        self.hub.mkdir()
        self.repo.mkdir()
        self.other.mkdir()
        self.config = self.hub / "config.toml"
        self.content = """version = 1
[swarm]
auto_open_board=false
[workspaces.demo]
path='../示例 项目'
access='worktree'
[workspaces.research]
path='../项目乙'
access='read'
"""
        self.config.write_text(self.content, encoding="utf-8")
        fake = {"HC_TERMINAL_ID":"t1","HERDR_SWARM_HOME":str(self.hub.parent/"本地数据"),
                "GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":os.devnull,"GIT_AUTHOR_NAME":"Test",
                "GIT_AUTHOR_EMAIL":"test@example.test","GIT_COMMITTER_NAME":"Test","GIT_COMMITTER_EMAIL":"test@example.test"}
        clean_env = {k:v for k,v in os.environ.items() if not k.upper().startswith(("GIT_", "HERDR_"))}
        self.start(patch.dict(os.environ, {**clean_env, **fake}, clear=True))
        self.start(patch.object(registry, "controller_root", return_value=self.hub))
        self.start(patch.object(swarm, "storage", return_value=str(self.hub.parent / "工作树")))
        self.terms = {"t1":self.terminal(1, self.hub)}
        self.start(patch.object(terminals,"hc",side_effect=self.hc))
        self.program = self.start(patch.object(terminals,"program",side_effect=lambda engine,permissions:[engine]))
        self.start(patch.object(terminals,"launch",side_effect=self.launch))
        self.send = self.start(patch.object(terminals,"send",return_value={"started":True}))
        self.sid = None

    def start(self,p):
        self.addCleanup(p.stop)
        return p.start()

    def terminal(self,index,folder,agent="codex",parent=None,sid="",member=""):
        return dict(address=f"t{index}",name=f"{sid}-{member}",state="live",parent=parent,cwd=str(folder),
                    created_ms=1000+index,turn=0,status=dict(app=agent,state="idle"),
                    labels={"hm.swarm":sid,"hm.member":member} if sid else {})

    def hc(self,cmd,*args):
        if cmd == "ls":
            return {"terminals":[{k:t[k] for k in ("address","name","state")} for t in self.terms.values()]}
        self.assertEqual(cmd,"get")
        if args[0] not in self.terms:
            raise Refused("offline")
        return self.terms[args[0]]

    def launch(self,parent,sid,member,cwd,argv):
        agent = "antigravity" if argv[0]=="agy" else "codex"
        term = self.terminal(len(self.terms)+1,cwd,agent,parent["address"],sid,member)
        self.terms[term["address"]] = term
        return term

    def call(self,cmd,*args,who="t1",sid=None):
        arglist = [cmd,*args]
        if cmd not in ("init","snapshot","workspaces"):
            arglist += ["--swarm",sid or self.sid]
        with patch.dict(os.environ,{"HC_TERMINAL_ID":who}):
            return swarm.command(registry.Registry(),swarm.parser().parse_args(arglist))

    def begin(self,project="demo",mode="research",who="t1"):
        data = self.call("init","--bind-self","--workspace-id",project,"--mode",mode,"--goal","合成测试",who=who)
        self.sid = data["swarm_id"]
        return self.sid

    def add(self,name="api",engine="agy",role="worker",who="t1"):
        self.call("add","--name",name,"--agent",engine,"--role",role,"--brief","执行独立检查",who=who)
        return list(self.terms)[-1]

    def tick(self):
        with board.connect_db() as db:
            return dispatcher.tick(db,self.sid,swarm.query(db,self.sid)["dispatcher"])

    def test_registry_isolation_revoke_and_no_cwd_fallback(self):
        self.assertRaises(Refused,self.begin,"absent")
        self.assertRaises(Refused,self.begin,"research","code")
        self.assertEqual(len(self.terms),1)
        self.begin()
        child = self.add()
        self.config.write_text(self.content.replace("../示例 项目","../项目乙"),encoding="utf-8")
        self.assertRaises(Refused,self.call,"post","--body","@api 操作")
        self.tick()
        self.send.assert_not_called()
        self.assertFalse(self.call("snapshot")["swarms"])
        self.config.write_text(self.content,encoding="utf-8")
        self.assertEqual(self.call("status")["status"],"paused")
        self.assertEqual(self.terms[child]["cwd"],str(self.repo))

    def test_new_launch_permissions_apply_to_add_and_revive_without_revoking_group(self):
        self.begin()
        self.assertEqual(self.call("workspaces")["cli_permissions"],"inherit")
        self.config.write_text(self.content.replace("[swarm]", "[swarm]\ncli_permissions='full'"),encoding="utf-8")
        child=self.add()
        self.program.assert_called_with("agy","full")
        self.assertEqual(self.call("workspaces")["cli_permissions"],"full")
        self.terms[child].update(state="exited",name="")
        self.call("revive","--name","api")
        self.program.assert_called_with("agy","full")
        self.add("web","codex")
        self.program.assert_called_with("codex","full")
        snapshot=self.call("snapshot")
        self.assertEqual(snapshot["activeSwarm"]["launch_permissions"], "full")
        self.assertEqual(snapshot["members"][1]["argv"],["--dangerously-skip-permissions"])
        self.assertEqual(snapshot["members"][2]["argv"],["--dangerously-bypass-approvals-and-sandbox"])
        self.config.write_text(self.content.replace("[swarm]", "[swarm]\ncli_permissions='other'"),encoding="utf-8")
        self.assertRaises(Refused,registry.Registry)

    def test_cross_project_members_never_match(self):
        first = self.begin()
        child = self.add()
        self.terms["t4"] = self.terminal(4,self.hub)
        second = self.begin("research",who="t4")
        self.assertNotEqual(first,second)
        self.assertRaises(Refused,self.call,"post","--body","test",who=child)
        self.assertRaises(Refused,self.call,"post","--body","test","--from","coordinator",sid=first,who=child)
        self.assertRaises(Refused,self.call,"add","--name","extra","--agent","agy","--brief","nested",sid=first,who=child)
        self.assertEqual(len(self.call("snapshot")["swarms"]),2)

    def test_startup_permission_and_idempotent_ack(self):
        self.begin()
        child = self.add()
        term = self.terms[child]
        for state in ("blocked","error",None,"working"):
            term["status"]["state"] = state
            self.tick()
            self.send.assert_not_called()
            if state == "blocked":
                self.assertIn("启动待授权",self.call("snapshot")["members"][1]["delivery_error"])
        term["status"]["state"] = "idle"
        self.tick()
        self.tick()
        self.assertEqual(self.send.call_count,1)
        term["status"]["state"] = "blocked"
        self.tick()
        self.assertIn("运行中待确认", self.call("snapshot")["members"][1]["delivery_error"])
        term["status"]["state"] = "working"
        self.tick()
        self.assertFalse(self.call("snapshot")["members"][1]["delivery_error"])
        self.assertEqual(self.send.call_count,1)
        self.call("post","--body","自己的消息不会清空未读",who=child)
        unread = self.call("inbox",who=child)["unread"]
        self.assertEqual([p["state"] for p in unread],["sent"])
        for expected in (1,0):
            result = self.call("ack","--through",str(unread[0]["seq"]),who=child)
            self.assertEqual(result["acknowledged"],expected)
        self.call("post","--body","@api中文提醒 @api")
        term["status"]["state"] = "working"
        self.call("park",who=child)
        term["turn"] += 1
        term["status"]["state"] = "done"
        self.tick()
        self.assertEqual(self.send.call_count,2)

    def test_unconfirmed_never_blindly_retries(self):
        self.begin()
        child = self.add()
        self.send.return_value = {"started":False}
        self.tick()
        self.tick()
        self.assertEqual(self.send.call_count,1)
        self.assertEqual(self.call("inbox",who=child)["unread"][0]["state"],"unconfirmed")
        self.assertIn("核实",self.call("snapshot")["members"][1]["delivery_error"])

    def test_read_only_snapshot_and_explicit_sender(self):
        self.assertEqual(self.call("snapshot")["swarms"],[])
        self.assertFalse(board.data_home().exists())
        self.begin()
        self.add()
        self.call("post","--from","user","--body","@all 已完成",who="")
        snap = self.call("snapshot")
        self.assertEqual(snap["active"]["task_summary"]["done"],0)
        self.assertEqual(snap["activeSwarm"]["workspace_id"],"demo")
        self.assertRaises(Refused,self.call,"post","--from","coordinator","--body","test",who="")
        self.send.assert_not_called()
        self.call("set","--status","paused",who="")
        self.tick()
        self.send.assert_not_called()

    def test_concurrent_posts_and_groups(self):
        self.begin()
        a = self.add("fix-1")
        b = self.add("fix-2","codex")
        self.assertRaises(Refused,self.add,"extra")
        def post(n):
            with board.connect_db() as db:
                return board.insert_post(db,self.sid,"coordinator",f"@fix 检查 {n}")["seq"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            self.assertEqual(sorted(pool.map(post,range(15))),list(range(4,19)))
        for who in (a,b):
            self.assertEqual(len(self.call("inbox",who=who)["unread"]),16)

    def test_permissions_and_locks(self):
        self.config.write_text("version = 2",encoding="utf-8")
        self.assertRaises(Refused,registry.Registry)
        lock = self.hub/"lock"
        with terminals.exclusive(lock):
            with self.assertRaises(Refused), terminals.exclusive(lock):
                self.fail()
        with terminals.exclusive(lock):
            self.assertTrue(lock.is_file())

    def test_recycled_terminal_identity(self):
        self.begin()
        child = self.add()
        self.terms[child]["created_ms"] += 1
        self.tick()
        self.send.assert_not_called()
        self.assertRaises(Refused,self.call,"post","--body","test",who=child)

    def test_real_git_candidate_verification_and_stale_sha(self):
        def git(path,*args):
            subprocess.run(["git",*args],cwd=path,capture_output=True,check=True)
        def change(path,filename,body):
            (path/filename).write_text(body,encoding="utf-8")
            git(path,"add","--",filename)
            git(path,"commit","-m","synthetic")
        git(self.repo,"init","-q")
        change(self.repo,"initial","1")
        base=gitflow.baseline(self.repo)
        self.begin(mode="code")
        a,b = self.add("api"),self.add("ui","codex")
        for who,file in ((a,"api.txt"),(b,"ui.txt")):
            change(Path(self.terms[who]["cwd"]),file,"A")
            self.call("submit","--summary","ready",who=who)
        first=self.call("integrate")["candidate_sha"]
        v=self.add("verifier","agy","verifier")
        self.assertRaises(Refused,self.call,"complete","--sha",first,"--summary","no")
        self.call("verify","--result","fail","--worker","api","--evidence","incorrect value","--sha",first,who=v)
        change(Path(self.terms[a]["cwd"]),"api.txt","B")
        self.call("submit","--summary","fixed",who=a)
        second=self.call("integrate")["candidate_sha"]
        self.assertNotEqual(first,second)
        self.assertRaises(Refused,self.call,"verify","--result","pass","--sha",first,"--evidence","stale",who=v)
        self.call("verify","--result","pass","--sha",second,"--evidence","tests passed",who=v)
        self.call("complete","--sha",second,"--summary","交付候选")
        self.assertEqual(self.call("status")["status"],"completed")
        self.assertEqual(gitflow.baseline(self.repo),base)

    def test_review_limit_and_no_automatic_fallback(self):
        self.begin()
        a=self.add()
        v=self.add("verifier","codex","verifier")
        for n in range(3):
            self.call("submit","--summary",f"try {n}",who=a)
            sha=self.call("integrate")["candidate_sha"]
            self.call("verify","--worker","api","--result","fail","--evidence","missing test","--sha",sha,who=v)
        self.assertEqual(self.call("status")["review_status"],"exhausted")
        self.assertRaises(Refused,self.call,"set","--status","active")

    def test_takeover_after_exit(self):
        self.begin()
        self.add()
        self.terms={"t8":self.terminal(8,self.hub,"antigravity")}
        self.assertFalse(self.tick())
        self.call("takeover",who="t8")
        self.assertEqual(self.call("status",who="t8")["members"][1]["lifecycle"],"stopped")
        self.call("revive","--name","api",who="t8")
        self.assertEqual(self.call("status",who="t8")["members"][1]["lifecycle"],"active")

    def test_only_controller_can_cancel_after_revocation(self):
        self.begin()
        child = self.add()
        self.assertRaises(Refused,self.call,"cancel",who=child)
        self.config.write_text("version=1",encoding="utf-8")
        self.assertEqual(self.call("cancel")["status"],"archived")
        self.assertFalse(self.tick())
        self.config.write_text(self.content,encoding="utf-8")
        self.assertTrue(self.begin())

    def test_revive_reconciles_old_unread_without_duplicate_worker(self):
        self.begin()
        child = self.add()
        self.send.return_value = {"started":False}
        self.tick()
        self.assertRaises(Refused,self.call,"revive","--name","api")
        self.terms[child]["state"] = "exited"
        self.terms[child]["name"] = ""
        self.call("revive","--name","api")
        current = list(self.terms)[-1]
        self.send.return_value = {"started":True}
        self.tick()
        self.tick()
        self.assertEqual(self.send.call_count,2)
        self.assertEqual(len(self.call("inbox",who=current)["unread"]),2)

    def test_no_implicit_authorization_or_retry(self):
        self.begin()
        child = self.add()
        self.terms[child]["status"]["state"] = "blocked"
        self.call("post","--body","@api 继续验证")
        self.tick()
        self.tick()
        self.send.assert_not_called()
        self.assertEqual(len(self.call("inbox",who=child)["unread"]),2)
        self.terms[child]["status"]["state"] = "idle"
        self.tick()
        self.tick()
        self.assertEqual(self.send.call_count,1)
        self.assertNotIn("继续验证", self.send.call_args.args[1])


class LauncherTests(unittest.TestCase):
    def test_native_cli_flags_are_explicit_and_specific_to_engine(self):
        with patch.object(terminals.shutil, "which", side_effect=lambda command:command):
            for agent,flag in (("codex","--dangerously-bypass-approvals-and-sandbox"),
                               ("agy","--dangerously-skip-permissions")):
                plain=terminals.program(agent)
                self.assertNotIn(flag,plain)
                self.assertEqual(terminals.program(agent,"full"),plain+[flag])
            self.assertRaises(Refused,terminals.program,"pi","full")


if __name__ == "__main__":
    unittest.main()
