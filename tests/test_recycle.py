"""Real CLI parser and SQLite, deterministic Core identity, clock and status transitions."""
import json
import time
import unittest
from unittest.mock import patch

import test_swarm_core as fixtures
import board
import journal
import recycle
import registry
from registry import Refused
import swarm
import terminals


class RecycleTests(unittest.TestCase):
    start = fixtures.SwarmTests.start
    terminal = fixtures.SwarmTests.terminal
    call = fixtures.SwarmTests.call
    begin = fixtures.SwarmTests.begin
    add = fixtures.SwarmTests.add
    tick = fixtures.SwarmTests.tick

    def setUp(self):
        fixtures.SwarmTests.setUp(self)
        self.kills = []
        self.uncertain = False
        self.begin()

    def launch(self,parent,sid,member,cwd,argv):
        t = fixtures.SwarmTests.launch(self,parent,sid,member,cwd,argv)
        t.update(status_ms=int(time.time()*1000),reported=True,die_with_parent=True,
                 keep=False,pid=300+len(self.terms),foreground={"cwd":str(cwd)})
        return t

    def hc(self,cmd,*args):
        if cmd=="ls":
            return {"terminals":[{"address":k,"name":v["name"],"state":v["state"]}
                                 for k,v in self.terms.items() if v["state"]=="live"]}
        if cmd=="kill":
            self.assertEqual(len(args),1)
            t = self.terms[args[0]]
            self.assertNotIn(t["labels"].get("hm.member"),("coordinator","dispatcher",None))
            self.assertIn(t["status"]["state"],("idle","done"))
            self.kills.append(args[0])
            if self.uncertain:
                raise Refused("unconfirmed")
            t.update(state="finished")
            return t.copy()
        return fixtures.SwarmTests.hc(self,cmd,*args)

    def parked(self,name="api",role="worker"):
        address = self.add(name,"agy",role)
        t = self.terms[address]
        t.update(turn=1)
        self.call("ack","--through",str(self.call("inbox",who=address)["unread"][-1]["seq"]),who=address)
        self.call("park",who=address)
        t["status"]["state"]="done"
        return address

    def status(self,value):
        self.call("set","--status",value)

    def test_active_never_swept_and_pause_can_resume_or_expire(self):
        a=self.parked()
        self.tick()
        self.assertFalse(self.kills)
        self.status("paused")
        now=time.time()
        with patch("time.time",return_value=now+1799):
            self.assertTrue(self.tick())
        self.status("active")
        with patch("time.time",return_value=now+1801):
            self.assertTrue(self.tick())
        self.assertFalse(self.kills)
        self.status("paused")
        with patch("time.time",return_value=now+1801):
            self.assertTrue(self.tick())
        self.assertEqual(self.kills,[a])
        self.assertEqual(self.call("snapshot")["members"][1]["lifecycle"],"stopped")
        self.status("active")
        self.call("revive","--name","api")
        self.assertEqual(self.call("snapshot")["members"][1]["lifecycle"],"active")
        self.assertNotEqual(list(self.terms)[-1],a)
        self.assertTrue(self.call("inbox",who=list(self.terms)[-1])["unread"])

    def test_completed_waits_five_minutes_and_for_idle(self):
        a=self.parked()
        self.call("submit","--summary","ready",who=a)
        sha=self.call("integrate")["candidate_sha"]
        v=self.parked("verifier","verifier")
        self.call("verify","--sha",sha,"--result","pass","--evidence","checked",who=v)
        self.call("complete","--sha",sha,"--summary","ok")
        now=time.time()
        with patch("time.time",return_value=now+299):
            self.assertTrue(self.tick())
        self.assertEqual(self.kills,[])
        self.terms[v]["status"]["state"]="working"
        with patch("time.time",return_value=now+301):
            self.assertTrue(self.tick())
        self.assertEqual(self.kills,[a])
        self.terms[v]["status"]["state"]="done"
        self.terms[v]["status_ms"]=int((now+310)*1000)
        with patch("time.time",return_value=now+600):
            self.assertTrue(self.tick())
        with patch("time.time",return_value=now+611):
            self.assertFalse(self.tick())
        self.assertEqual(self.kills,[a,v])
        self.assertEqual(self.call("status")["review_status"],"passed")
        self.assertEqual(self.call("status")["candidate_sha"],sha)

    def test_archive_skips_running_approval_and_failed_then_reclaims(self):
        a=self.parked()
        self.call("cancel")
        t=self.terms[a]
        for state in ("working","blocked","error",None):
            t["status"]["state"]=state
            self.assertTrue(self.tick())
            self.assertEqual(self.kills,[])
        t["status"]["state"]="done"
        self.assertFalse(self.tick())
        self.assertFalse(self.tick())
        self.assertEqual(self.kills,[a])
        self.assertEqual(self.call("snapshot")["swarms"],[])
        with board.connect_db(read=True) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM events WHERE kind='reclaimed'").fetchone()[0],1)
            self.assertGreater(db.execute("SELECT count(*) FROM posts").fetchone()[0],0)

    def test_handoff_releases_only_retired_member(self):
        old=self.parked()
        other=self.parked("ui")
        self.call("submit","--summary","ready",who=old)
        self.call("handoff","--name","api","--summary","complete")
        self.assertTrue(self.tick())
        self.assertEqual(self.kills,[old])
        self.assertEqual(self.terms[other]["state"],"live")
        with board.connect_db(read=True) as db:
            m=next(m for m in swarm.roster(db,self.sid) if m["name"]=="api")
            self.assertEqual(m["lifecycle"],"killed")
            self.assertTrue(m["submitted"])

    def test_preview_and_confirm_scope_actor_and_single_use(self):
        a=self.parked()
        other=self.parked("ui")
        opts=("--name","api")
        self.assertRaises(Refused,self.call,"reap",who=other)
        self.assertRaises(Refused,self.call,"reap","--name","coordinator")
        self.assertRaises(Refused,self.call,"reap","--apply")
        plan=self.call("reap",*opts,who="")
        self.assertEqual(plan["eligible"],["api"])
        self.assertEqual(self.kills,[])
        apply=("--apply","--ticket",plan["ticket"])
        self.assertRaises(Refused,self.call,"reap",*apply)
        with patch("time.time",return_value=time.time()+61):
            self.assertRaises(Refused,self.call,"reap",*opts,*apply)
        self.assertEqual(self.call("reap",*opts,*apply,who="")["reclaimed"],["api"])
        self.assertRaises(Refused,self.call,"reap",*opts,*apply)
        self.assertEqual(self.kills,[a])
        self.assertEqual(self.terms[other]["state"],"live")

    def test_stale_confirmation_parent_reuse_and_manual_takeover(self):
        a=self.parked()
        ticket=self.call("reap")["ticket"]
        t=self.terms[a]
        for field,value in (("turn",23),("keep",True),("die_with_parent",False),("reported",False),
                            ("created_ms",5000),("name","other"),("cwd",str(self.other)),
                            ("labels",{}),("parent","missing"),("foreground",{"pid":9999})):
            with self.subTest(field=field),patch.dict(t,{field:value}):
                self.assertRaises(Refused,self.call,"reap","--apply","--ticket",ticket)
        with patch.dict(self.terms["t1"],{"created_ms":1234567}):
            self.assertFalse(self.call("reap",who="")["eligible"])
        self.status("paused")
        self.assertRaises(Refused,self.call,"reap","--apply","--ticket",ticket)
        self.assertFalse(self.kills)

    def test_last_moment_turn_change_releases_fence_without_kill(self):
        a=self.parked()
        plan=self.call("reap")
        original=journal.intent
        def racing_intent(*args):
            op=original(*args)
            self.terms[a]["status"]["state"]="working"
            return op
        with patch.object(journal,"intent",side_effect=racing_intent):
            result=self.call("reap","--apply","--ticket",plan["ticket"])
        self.assertTrue(result["skipped"])
        self.assertEqual(self.call("snapshot")["members"][1]["lifecycle"],"active")
        self.assertFalse(self.kills)

    def test_pending_delivery_and_ops_lock_prevent_reaping(self):
        a=self.parked()
        self.call("post","--body","@api check")
        self.assertFalse(self.call("reap")["eligible"])
        self.tick()
        self.assertEqual(self.call("inbox",who=a)["unread"][0]["state"],"sent")
        self.status("paused")
        with patch("time.time",return_value=time.time()+1900):
            self.assertTrue(self.tick())
            self.assertFalse(self.kills)
            self.call("ack","--through","3",who=a)
            with terminals.exclusive(board.data_home()/"runtime"/(self.sid+".ops")):
                self.assertTrue(self.tick())
                self.assertFalse(self.kills)
            self.tick()
        self.assertEqual(self.kills,[a])

    def test_unknown_kill_result_is_not_retried(self):
        a=self.parked()
        self.call("cancel")
        self.uncertain=True
        self.tick()
        self.tick()
        self.assertEqual(self.kills,[a])
        with board.connect_db(read=True) as db:
            self.assertEqual(swarm.roster(db,self.sid)[1]["delivery_error"],recycle.UNKNOWN)

    def test_automatic_can_be_disabled_without_revoking_group(self):
        a=self.parked()
        self.config.write_text(self.content+"\n[swarm.recycle]\nenabled=false\n",encoding="utf-8")
        self.call("cancel")
        self.assertFalse(self.tick())
        self.assertFalse(self.kills)
        ticket=self.call("reap")["ticket"]
        self.call("reap","--apply","--ticket",ticket)
        self.assertEqual(self.kills,[a])
        for invalid in ("enabled=1","paused_minutes=-1","completed_minutes=true","bad=true"):
            self.config.write_text(self.content+"\n[swarm.recycle]\n"+invalid+"\n",encoding="utf-8")
            self.assertRaises(Refused,registry.Registry)


    def test_transient_core_query_failure_does_not_abandon_final_cleanup(self):
        a=self.parked()
        self.call("cancel")
        def offline(cmd,*args):
            if cmd=="get" and args[0]==a:
                raise Refused("timeout")
            return self.hc(cmd,*args)
        with patch.object(terminals,"hc",side_effect=offline):
            self.assertTrue(self.tick())
        self.assertFalse(self.kills)
        self.assertFalse(self.tick())
        self.assertEqual(self.kills,[a])

    def test_interrupted_archive_needs_reconciliation_and_new_confirmation(self):
        a=self.parked()
        self.call("cancel")
        with board.connect_db() as db:
            db.execute("UPDATE members SET lifecycle='stopped',delivery_error=? WHERE name='api'",(recycle.UNKNOWN,))
            op=journal.intent(db,self.sid,"reap","api")
        self.tick()
        self.assertFalse(self.kills)
        self.call("reconcile","--id",str(op),"--summary","still live")
        self.tick()
        self.assertFalse(self.kills)
        plan=self.call("reap","--name","api")
        self.assertEqual(plan["eligible"],["api"])
        self.call("reap","--name","api","--apply","--ticket",plan["ticket"])
        self.assertEqual(self.kills,[a])

    def test_acknowledged_busy_turn_finishes_after_cancel_but_not_a_new_user_turn(self):
        a=self.add()
        b=self.add("other")
        for address in (a,b):
            t=self.terms[address]
            t["status"]["state"]="working"
            msg=self.call("inbox",who=address)["unread"][-1]["seq"]
            self.call("ack","--through",str(msg),who=address)
        self.call("cancel")
        self.assertTrue(self.tick())
        for address in (a,b):
            self.terms[address]["status"]["state"]="done"
        self.terms[a]["turn"]=1
        self.terms[b]["turn"]=2
        self.assertFalse(self.tick())
        self.assertEqual(self.kills,[a])
        self.assertEqual(self.terms[b]["state"],"live")

    def test_manual_reclaim_while_paused_does_not_discard_queued_messages(self):
        self.parked()
        self.status("paused")
        plan=self.call("reap")
        self.call("reap","--apply","--ticket",plan["ticket"])
        self.status("active")
        self.call("post","--body","@api follow up")
        self.call("revive","--name","api")
        new=list(self.terms)[-1]
        self.assertIn("follow up",json.dumps(self.call("inbox",who=new)))
