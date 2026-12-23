import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_broker  # noqa: E402
from test_broker import server  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIELDS = {"job_id", "subject", "from_account", "to_account", "target_bot", "age_seconds",
          "expires_in_seconds", "approval_expires_at"}


class Base(test_broker.Base):
    def setUp(self):
        super().setUp()
        self.routes()

    def waiting(self, **reply):
        job = self.req("/api/v1/send", "personal", self.msg(reply_to_bot="home"))[1]["job_id"]
        code, body = self.req("/api/v1/reply", "work", {"job_id": job, "status": "waiting_approval",
                                                        "plan": "p", **reply})
        self.assertEqual(code, 200, body)
        return job

    def row(self, job):
        with self.broker.db() as db:
            return dict(db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone())

    def age(self, job, seconds):
        """Move a job's approval window into the past."""
        with self.broker.db() as db:
            db.execute("UPDATE jobs SET approval_requested_at=approval_requested_at-?, "
                       "approval_expires_at=approval_expires_at-? WHERE id=?", (seconds, seconds, job))

    def decide(self, who, job, decision, **kw):
        return self.req("/api/v1/approve", who, {"job_id": job, "decision": decision, **kw})

    def listed(self, who, query=""):
        code, body = self.req("/api/v1/approvals" + query, who)
        self.assertEqual(code, 200, body)
        return [a["job_id"] for a in body]


class TTLTests(Base):
    def ttl_of(self, job):
        row = self.row(job)
        return row["approval_expires_at"] - row["approval_requested_at"]

    def test_default_is_four_hours(self):
        job = self.waiting()
        self.assertEqual(self.ttl_of(job), 14400)
        view = self.req("/api/v1/status/" + job, "personal")[1]
        self.assertEqual(view["approval_expires_at"] - view["approval_requested_at"], 14400)

    def test_env_var(self):
        for raw, expected in (("90", 90), ("", 14400), ("nonsense", 14400), ("-1", 14400)):
            with mock.patch.dict(os.environ, {server.APPROVAL_TTL_ENV: raw}), \
                    mock.patch("sys.stderr", io.StringIO()):
                self.assertEqual(server.Broker(self.tmp.name).approval_ttl, expected, raw)

    def test_override_rest_and_mcp(self):
        self.assertEqual(self.ttl_of(self.waiting(approval_ttl_seconds=120)), 120)
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        err, _ = self.tool("work", "broker_reply", {"job_id": job, "status": "waiting_approval", "plan": "p",
                                                    "approval_ttl_seconds": 600})
        self.assertFalse(err)
        self.assertEqual(self.ttl_of(job), 600)

    def test_override_validation(self):
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        base = {"job_id": job, "status": "waiting_approval", "plan": "p"}
        for bad in (0, -5, "60", 1.5, True, server.MAX_APPROVAL_TTL + 1):
            self.assertEqual(self.req("/api/v1/reply", "work", {**base, "approval_ttl_seconds": bad})[0], 400, bad)
        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": job, "approval_ttl_seconds": 60})[0], 400)

    def test_clamped_to_job_expiry(self):
        job = self.waiting(approval_ttl_seconds=server.MAX_APPROVAL_TTL)
        row = self.row(job)
        self.assertEqual(row["approval_expires_at"], row["expires_at"])
        with self.broker.db() as db:
            db.execute("UPDATE jobs SET expires_at=1, approval_expires_at=1 WHERE id=?", (job,))
        view = self.req("/api/v1/status/" + job, "personal")[1]
        self.assertEqual((view["status"], view["status_note"]), ("expired", "Job expired"))


class ExpiryTests(Base):
    def expired_job(self):
        job = self.waiting()
        self.age(job, 14401)
        return job

    def test_on_status(self):
        view = self.req("/api/v1/status/" + self.expired_job(), "work")[1]
        self.assertEqual((view["status"], view["status_note"]), ("expired", "Approval timed out after 4h"))

    def test_on_inbox_with_custom_ttl_note(self):
        job = self.waiting(approval_ttl_seconds=120)
        self.age(job, 121)
        view = self.req("/api/v1/inbox?status=expired", "personal")[1]["jobs"][0]
        self.assertEqual((view["job_id"], view["status_note"]), (job, "Approval timed out after 2m"))

    def test_on_approvals(self):
        job = self.expired_job()
        self.assertEqual(self.listed("personal"), [])
        self.assertEqual(self.row(job)["status"], "expired")

    def test_approve_and_reject_return_409_and_persist(self):
        for decision in ("approve", "reject"):
            job = self.expired_job()
            code, body = self.decide("personal", job, decision)
            self.assertEqual(code, 409)
            self.assertIn("expired", body["error"])
            self.assertEqual(self.row(job)["status"], "expired")

    def test_reply_after_expiry(self):
        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": self.expired_job()})[0], 409)

    def test_quiet_sweep(self):
        self.routes(webhook_url=self.hook_url)
        job = self.waiting()
        self.wait(lambda: len(self.hook.seen) == 2)
        self.age(job, 14401)
        sweeper = server.Broker(self.tmp.name, sweep_seconds=0.02)
        with sweeper.db() as db:
            before = db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0]
        import threading
        thread = threading.Thread(target=sweeper._sweeper, daemon=True)
        thread.start()
        try:
            self.wait(lambda: self.row(job)["status"] == "expired")  # row() does not expire on read
        finally:
            sweeper.stop()
            thread.join(5)
        with sweeper.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0], before)
        self.assertEqual(len(self.hook.seen), 2)

    def test_start_worker_starts_sweeper(self):
        broker = server.Broker(self.tmp.name)
        with mock.patch.object(server.threading, "Thread") as thread:
            broker.start_worker()
        self.assertIn(broker._sweeper, [c.kwargs["target"] for c in thread.call_args_list])
        self.assertEqual(broker.sweep_seconds, 60)


class ListTests(Base):
    def test_fields_and_scope(self):
        job = self.waiting(summary="needs a yes")
        self.age(job, 100)
        for who, source in (("personal", "work"), ("work", "personal")):
            items = self.req("/api/v1/approvals", who)[1]
            self.assertEqual(len(items), 1)
            item = items[0]
            self.assertEqual(set(item), FIELDS | {"summary", "untrusted_origin"})
            self.assertEqual((item["job_id"], item["subject"], item["from_account"], item["to_account"],
                              item["target_bot"], item["summary"]),
                             (job, "s", "personal", "work", "builder", "needs a yes"))
            self.assertTrue(100 <= item["age_seconds"] < 110)
            self.assertTrue(14290 <= item["expires_in_seconds"] <= 14300)
            self.assertEqual(item["untrusted_origin"]["source_account"], source)
        self.assertEqual(self.listed("other"), [])

    def test_no_summary_and_direction(self):
        job = self.waiting()
        self.assertNotIn("summary", self.req("/api/v1/approvals", "personal")[1][0])
        self.assertEqual(self.listed("personal", "?direction=outgoing"), [job])
        self.assertEqual(self.listed("personal", "?direction=incoming"), [])
        self.assertEqual(self.listed("work", "?direction=incoming"), [job])
        self.assertEqual(self.listed("work", "?direction=outgoing"), [])
        self.assertEqual(self.req("/api/v1/approvals?direction=x", "work")[0], 400)
        self.assertEqual(self.req("/api/v1/approvals?account=work", "personal")[0], 400)

    def test_only_waiting_and_auth(self):
        self.req("/api/v1/send", "personal", self.msg())
        self.assertEqual(self.listed("personal"), [])
        self.assertEqual(self.req("/api/v1/approvals")[0], 401)
        self.assertEqual(self.req("/api/v1/approvals", headers={"Authorization": "Bearer " + self.disc})[0], 401)

    def test_mcp(self):
        job = self.waiting()
        err, items = self.tool("work", "broker_approvals", {})
        self.assertFalse(err)
        self.assertLessEqual(FIELDS, set(items[0]))
        self.assertEqual(items[0]["job_id"], job)
        self.assertEqual(self.tool("work", "broker_approvals", {"direction": "outgoing"}), (False, []))


class DismissTests(Base):
    def test_either_side_and_idempotent(self):
        for who in ("personal", "work"):
            job = self.waiting()
            code, body = self.decide(who, job, "dismiss", note="not needed")
            self.assertEqual((code, body["status"]), (200, "dismissed"))
            self.assertEqual((body["dismissal"]["by"], body["dismissal"]["note"]), (who, "not needed"))
            code, again = self.decide("work", job, "dismiss", note="other")
            self.assertEqual((code, again["status"], again["dismissal"]["note"]), (200, "dismissed", "not needed"))
        self.assertEqual(self.listed("personal"), [])

    def test_expired_is_200_and_stays_expired(self):
        job = self.waiting()
        self.age(job, 14401)
        for _ in range(2):
            code, body = self.decide("personal", job, "dismiss")
            self.assertEqual((code, body["status"]), (200, "expired"))

    def test_mcp(self):
        job = self.waiting()
        for _ in range(2):
            err, body = self.tool("work", "broker_approve", {"job_id": job, "decision": "dismiss"})
            self.assertEqual((err, body["status"]), (False, "dismissed"))

    def test_quiet(self):
        self.routes(webhook_url=self.hook_url)
        job = self.waiting()
        with self.broker.db() as db:
            before = db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0]
        self.assertFalse(self.decide("personal", job, "dismiss")[1]["webhook_queued"])
        with self.broker.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0], before)

    def test_refusals(self):
        job = self.waiting()
        self.assertEqual(self.decide("other", job, "dismiss")[0], 404)
        self.assertEqual(self.decide("work", job, "dismiss", classification="internal")[0], 403)
        queued = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        self.assertEqual(self.decide("personal", queued, "dismiss")[0], 409)

    def test_dismissed_is_terminal(self):
        job = self.waiting()
        self.decide("personal", job, "dismiss")
        self.assertEqual(self.decide("personal", job, "approve")[0], 409)
        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": job})[0], 409)
        with self.broker.db() as db:
            db.execute("UPDATE jobs SET expires_at=1 WHERE id=?", (job,))
        self.assertEqual(self.req("/api/v1/status/" + job, "personal")[1]["status"], "dismissed")

    def test_approve_reject_still_strict(self):
        job = self.waiting()
        for decision in ("approve", "reject"):
            self.assertEqual(self.decide("work", job, decision)[0], 403)
        self.assertEqual(self.decide("personal", job, "approve")[0], 200)
        self.assertEqual(self.decide("personal", job, "approve")[0], 409)


class MigrationTests(unittest.TestCase):
    def test_old_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = sqlite3.connect(os.path.join(tmp, "broker.db"))
            db.executescript(server.SCHEMA)
            now = int(time.time())
            for job, status, updated in (("fresh", "waiting_approval", now - 100),
                                         ("stale", "waiting_approval", now - 20000),
                                         ("done", "completed", now - 20000)):
                db.execute("INSERT INTO jobs(id,from_account,to_account,status,metadata,created_at,updated_at,"
                           "expires_at) VALUES(?,'a','b',?,'{}',?,?,?)",
                           (job, status, now - 30000, updated, now + 86400))
            db.commit()
            db.close()
            with mock.patch("sys.stderr", io.StringIO()):
                broker = server.Broker(tmp)
            server.Broker(tmp)  # second start is a no-op
            self.assertEqual([a["job_id"] for a in broker.approvals("a")], ["fresh"])
            with broker.db() as db:
                rows = {r["id"]: dict(r) for r in db.execute("SELECT * FROM jobs")}
            self.assertEqual(rows["fresh"]["approval_expires_at"], now - 100 + 14400)
            self.assertEqual(rows["stale"]["status"], "expired")
            self.assertEqual(rows["stale"]["status_note"], "Approval timed out after 4h")
            self.assertIsNone(rows["done"]["approval_expires_at"])


class CLITests(Base):
    def cli(self, who, *args):
        env = {**os.environ, "GROK_BROKER_URL": self.url, "GROK_BROKER_TOKEN": self.tok[who]}
        return subprocess.run([sys.executable, os.path.join(ROOT, "bin", "broker-cli"), *args], env=env,
                              capture_output=True, text=True, timeout=20)

    def test_commands(self):
        jobs = [self.req("/api/v1/send", "personal", self.msg())[1]["job_id"] for _ in range(3)]
        for job in jobs:
            r = self.cli("work", "reply", job, "--status", "waiting_approval", "--plan", "p",
                         "--approval-ttl-seconds", "300")
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(json.loads(self.cli("personal", "approvals").stdout)), 3)
        for args in (("dismiss", jobs[0], "--note", "n"), ("approve", jobs[1], "--decision", "dismiss"),
                     ("approve", jobs[2], "approve"), ("dismiss", jobs[0])):
            r = self.cli("personal", *args)
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(self.cli("personal", "approvals").stdout), [])
        self.assertEqual(self.cli("personal", "approve", jobs[0]).returncode, 2)

    def test_ctl(self):
        job = self.waiting()
        env = {**os.environ, "GROK_BROKER_DATA": self.tmp.name}
        ctl = lambda *a: subprocess.run([sys.executable, os.path.join(ROOT, "bin", "broker-ctl"), *a], env=env,
                                        capture_output=True, text=True, timeout=20)
        self.assertIn(job, ctl("approvals").stdout)
        for _ in range(2):
            self.assertIn("dismissed", ctl("dismiss", job).stdout)
        self.assertEqual(ctl("approvals").stdout, "")


if __name__ == "__main__":
    unittest.main()
