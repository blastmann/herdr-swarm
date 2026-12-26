"""Single dispatch uses the same SQLite board and Core tree as team runs."""
import concurrent.futures
import os
import time
import unittest
from unittest.mock import patch

import test_swarm_core as fixtures
import board
import dispatcher
import registry
from registry import Refused
import swarm
import terminals


class DispatchTests(unittest.TestCase):
    setUp = fixtures.SwarmTests.setUp
    start = fixtures.SwarmTests.start
    terminal = fixtures.SwarmTests.terminal
    launch = fixtures.SwarmTests.launch
    hc = fixtures.SwarmTests.hc
    call = fixtures.SwarmTests.call
    tick = fixtures.SwarmTests.tick
    begin = fixtures.SwarmTests.begin
    add = fixtures.SwarmTests.add

    def dispatch(self, *args):
        cmd = ["dispatch","--bind-self","--workspace-id","research","--agent","agy",
               "--request-id","inspection-01","--goal","检查定时器最近结果","--brief","核实最近运行与证据",*args]
        row = swarm.command(registry.Registry(),swarm.parser().parse_args(cmd))
        self.sid = row["swarm_id"]
        return row

    def ack(self, who):
        data = self.call("board",who=who)
        self.call("ack","--through",str(data["posts"][-1]["seq"]),who=who)

    def submit(self):
        self.ack("t3")
        r = self.call("submit","--summary","上轮退出码为零，未运行新任务",who="t3")
        self.ack("t1")
        return r["candidate_sha"]

    def review(self,sha,result="pass",who="t1"):
        return self.call("decide","--sha",sha,"--result",result,"--evidence","已核对退出记录",who=who)

    def test_shared_board_delivery_and_review(self):
        r = self.dispatch()
        self.assertFalse(r["reused"])
        self.assertEqual(self.terms["t3"]["parent"],"t1")
        self.assertEqual(self.terms["t3"]["cwd"],str(self.other))
        self.assertEqual(self.call("board")["workflow"],"dispatch")
        self.tick()
        self.assertEqual(self.send.call_count,1)
        self.assertNotIn("核实最近运行",self.send.call_args.args[1])
        self.assertIn("禁止",self.send.call_args.args[1])
        self.assertRaises(Refused,self.call,"submit","--summary","提前提交",who="t3")
        sha = self.submit()
        snap = self.call("snapshot")
        self.assertEqual(snap["swarms"][0]["workflow"],"dispatch")
        self.assertEqual(snap["activeSwarm"]["review_status"],"awaiting_controller")
        self.assertEqual(snap["active"]["tasks"][0]["status"],"awaiting_controller")
        self.assertEqual(snap["active"]["task_summary"],dict(done=0,total=1))
        self.assertEqual(self.call("board")["candidate_sha"],sha)
        self.assertRaises(Refused,self.review,sha,"pass","t3")
        self.assertRaises(Refused,self.review,sha,"pass","")
        self.assertRaises(Refused,self.call,"complete","--sha",sha,"--summary","跳过复核")
        self.assertRaises(Refused,self.call,"integrate")
        self.assertEqual(self.review(sha)["review_status"],"accepted")
        self.assertRaises(Refused,self.review,sha)
        snap = self.call("snapshot")
        self.assertEqual(snap["active"]["task_summary"],dict(done=1,total=1))
        self.assertEqual(snap["activeSwarm"]["review_steps"],
                         [dict(seq=3,status="awaiting_controller"),dict(seq=4,status="done")])
        self.assertEqual(snap["activeSwarm"]["status"],"completed")
        self.assertEqual(snap["activeSwarm"]["review_status"],"accepted")
        self.assertTrue(snap["activeSwarm"]["reflections"])
        self.assertTrue(snap["activeSwarm"]["checkpoints"])
        self.assertTrue(any(e["kind"]=="controller_review" for e in snap["activeSwarm"]["events"]))
        self.assertTrue(self.dispatch()["reused"])
        self.assertEqual(len(self.terms),3)

    def test_same_reference_and_stale_version(self):
        r = self.dispatch()
        lock_dir = board.data_home()/"runtime"
        locks = set(lock_dir.glob("*.ops"))
        self.assertTrue(self.dispatch()["reused"])
        self.assertRaises(Refused,self.dispatch,"--goal","另一个任务")
        self.assertEqual(set(lock_dir.glob("*.ops")),locks)
        self.assertEqual(len(self.terms),3)
        first = self.submit()
        second = self.submit()
        self.assertNotEqual(first,second)
        self.assertRaises(Refused,self.review,first)
        self.call("post","--from","user","--body","@coordinator 还要核对上次运行",who="")
        self.assertRaises(Refused,self.review,second)
        self.ack("t1")
        self.assertEqual(self.review(second,"fail")["review_status"],"rework")
        self.assertEqual(self.call("snapshot")["active"]["task_summary"]["done"],0)
        self.assertEqual(self.call("inbox",who="t3")["unread"][-1]["kind"],"decision")
        self.assertRaises(Refused,self.review,second)
        sha = self.submit()
        self.assertEqual(self.review(sha)["status"],"completed")
        self.assertEqual(r["swarm_id"],self.sid)

    def test_rework_limit_and_no_background_retries(self):
        self.dispatch()
        for _ in range(3):
            result = self.review(self.submit(),"fail")
        self.assertEqual(result["review_status"],"exhausted")
        self.assertEqual(result["status"],"paused")
        self.assertRaises(Refused,self.call,"fork","--id","1")
        self.assertRaises(Refused,self.call,"set","--status","active")
        self.assertEqual(len(self.terms),3)

    def test_recycle_only_after_review_and_keep_completed_card(self):
        self.dispatch()
        self.ack("t3")
        thread = self.terms["t3"]
        thread.update(reported=True, status_ms=int(time.time()*1000), keep=False,
                      die_with_parent=True, pid=302, foreground={"cwd":str(self.other)})
        sha = self.submit()
        self.call("park",who="t3")
        thread["status"]["state"]="done"
        self.assertTrue(self.tick())
        self.review(sha)
        calls = []

        def simulated_core(cmd,*args):
            if cmd=="kill":
                calls.append(args[0])
                thread.update(state="finished")
                return thread
            return self.hc(cmd,*args)

        now = time.time()
        with patch.object(terminals,"hc",side_effect=simulated_core):
            with patch("time.time",return_value=now+299):
                self.assertTrue(self.tick())
                self.assertFalse(calls)
            with patch("time.time",return_value=now+301):
                self.assertFalse(self.tick())
        self.assertEqual(calls,["t3"])
        card = self.call("snapshot")["active"]
        self.assertEqual(card["members"][1]["lifecycle"],"stopped")
        self.assertEqual(card["swarm"]["review_status"],"accepted")
        self.assertEqual(card["tasks"][0]["status"],"done")
        self.assertTrue(any(e["kind"]=="reclaimed" for e in card["swarm"]["events"]))

    def test_team_cannot_downgrade_even_with_one_worker(self):
        self.begin()
        self.add()
        self.call("submit","--summary","交付",who="t3")
        sha = self.call("integrate")["candidate_sha"]
        self.assertEqual(self.call("status")["workflow"],"team")
        self.assertRaises(Refused,self.review,sha)
        self.assertRaises(Refused,self.call,"complete","--sha",sha,"--summary","越权")
        self.assertEqual(self.call("status")["review_status"],"review")

    def test_fork_cannot_reset_rework_or_skip_decision(self):
        self.dispatch()
        sha = self.submit()
        self.assertRaises(Refused,self.call,"fork","--id","1")
        self.review(sha,"fail")
        self.ack("t3")
        self.assertEqual(self.call("fork","--id","1")["attempt"],2)
        self.assertEqual(self.call("snapshot")["activeSwarm"]["rounds"],1)
        self.add("other")
        self.assertRaises(Refused,self.add,"extra")
        self.assertEqual(self.call("board",who="t4")["workflow"],"dispatch")

    def test_pi_single_prompt_has_no_team_actions(self):
        text=dispatcher.instructions({"swarm_id":"sw-12345678"},
            {"name":"observer","role":"worker","agent_key":"pi"},2,single=True)
        for action in ("verify","confirm","代码提交"):
            self.assertNotIn(action,text)
        for action in ("ack","submit","park"):
            self.assertIn(action,text)

    def test_dispatch_constraints_and_registry_revocation(self):
        for args in [("--specialty","developer"),("--name","verifier"),("--workspace-id","unknown"),
                     ("--specialty","ops_observer"),("--request-id","not valid"),("--goal","token=example")]:
            self.assertRaises(Refused,self.dispatch,*args)
        self.assertEqual(self.call("snapshot")["swarms"],[])
        self.dispatch()
        self.assertRaises(Refused,self.add,"second")
        self.assertRaises(Refused,self.add,"verifier","agy","verifier")
        self.assertRaises(Refused,self.call,"handoff","--name","worker","--summary","交接")
        self.assertEqual(len(self.terms),3)
        with patch.dict(os.environ,{"HC_TERMINAL_ID":"t3"}):
            self.assertRaises(Refused,self.dispatch)
        sha = self.submit()
        self.config.write_text(self.content.replace("项目乙","示例 项目"),encoding="utf-8")
        self.assertRaises(Refused,self.review,sha)
        self.assertEqual(self.call("snapshot")["swarms"],[])
        self.assertEqual(self.call("cancel")["status"],"archived")

    def test_opt_in_ops_no_implicit_hub_or_new_permissions(self):
        self.assertRaises(Refused,self.dispatch,"--workspace-id","ops","--specialty","ops_observer")
        self.config.write_text(self.content+"\n[workspaces.ops]\npath='.'\naccess='read'\n",encoding="utf-8")
        self.assertRaises(Refused,self.dispatch,"--workspace-id","ops","--specialty","ops_observer","--agent","pi")
        self.dispatch("--workspace-id","ops","--specialty","ops_observer")
        self.assertEqual(self.terms["t3"]["cwd"],str(self.hub))
        data = self.call("board",who="t3")
        self.assertIn("hc_read",data["instructions"]["tools"])
        self.assertEqual(data["mode"],"research")
        self.assertRaises(Refused,registry.Registry().resolve,"ops","code")

    def test_launch_failure_remains_visible_and_recoverable(self):
        def start(parent,sid,member,cwd,argv):
            if member=="dispatcher":
                t = self.launch(parent,sid,member,cwd,argv)
                t["labels"]["hm.protocol"]="4"
                return t
            raise Refused("未确认")

        with patch.object(terminals,"launch",side_effect=start):
            self.assertRaises(Refused,self.dispatch)
        snap = self.call("snapshot")
        self.assertEqual(snap["activeSwarm"]["status"],"paused")
        sid = snap["activeSwarm"]["swarm_id"]
        self.assertEqual(self.dispatch()["swarm_id"],sid)
        self.assertEqual(len(self.terms),2)
        self.assertRaises(Refused,self.call,"set","--status","active")
        self.assertRaises(Refused,self.call,"revive","--name","worker")
        self.call("reconcile","--id",str(snap["activeSwarm"]["pending"][0]["id"]),"--summary","未启动")
        self.call("set","--status","active")
        self.call("revive","--name","worker")
        self.assertEqual(len(self.terms),3)

    def test_dispatcher_failure_preserves_seat_for_takeover(self):
        with patch.object(terminals,"start_dispatcher",side_effect=Refused("启动失败")):
            self.assertRaises(Refused,self.dispatch)
        self.assertEqual(self.dispatch()["status"],"paused")
        self.assertRaises(Refused,self.call,"set","--status","active")
        self.assertEqual(len(self.terms),1)
        self.call("takeover")
        self.call("revive","--name","worker")
        self.assertEqual(len(self.terms),3)

    def test_concurrent_duplicate_uses_one_child(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.dispatch(), range(2)))
        self.assertEqual({x["swarm_id"] for x in results},{self.sid})
        self.assertEqual(sum(x["reused"] for x in results),1)
        self.assertEqual(len(self.terms),3)

    def test_older_readonly_snapshot_and_next_write(self):
        self.begin()
        with board.connect_db() as db:
            db.execute("DROP TABLE dispatches")
        self.assertEqual(self.call("snapshot")["activeSwarm"]["workflow"],"team")
        self.call("cancel")
        self.dispatch()
        self.assertEqual(self.call("snapshot")["activeSwarm"]["workflow"],"dispatch")
