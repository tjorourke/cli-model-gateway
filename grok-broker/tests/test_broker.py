import hashlib
import hmac
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402


class Hook(BaseHTTPRequestHandler):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.seen.append((self.path, dict(self.headers), raw))
        self.send_response(self.server.code)
        if self.server.code == 302:
            self.send_header("Location", "/redirected")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.broker = server.Broker(self.tmp.name, retry_delays=(0,))
        self.tok = {"personal": "test-personal", "work": "test-work", "other": "test-other"}
        for name, token in self.tok.items():
            self.broker.set_account(name, token)
        self.disc = "test-discovery"
        server.write_private(os.path.join(self.tmp.name, "config.json"),
                             json.dumps({"discovery_key_sha256": server.sha256(self.disc)}))
        self.http = server.make_server(self.broker, "127.0.0.1", 0)
        self.hook = ThreadingHTTPServer(("127.0.0.1", 0), Hook)
        self.hook.seen, self.hook.code = [], 200
        for s in (self.http, self.hook):
            threading.Thread(target=s.serve_forever, daemon=True).start()
        self.broker.start_worker()
        server.Handler.log_request = lambda *a, **k: None
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        self.hook_url = f"http://127.0.0.1:{self.hook.server_port}"

    def tearDown(self):
        self.broker.stop()
        for s in (self.http, self.hook):
            s.shutdown()
            s.server_close()
        self.tmp.cleanup()

    def req(self, path, who=None, data=None, headers=None, method=None):
        h = {"Content-Type": "application/json", **(headers or {})}
        if who:
            h["X-Broker-Token"] = self.tok[who]
        r = urllib.request.Request(self.url + path, headers=h, method=method,
                                   data=None if data is None else json.dumps(data).encode())
        try:
            with urllib.request.urlopen(r, timeout=10) as res:
                return res.status, json.loads(res.read() or b"null")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")

    def rpc(self, method, params=None, who="personal", headers=None):
        return self.req("/mcp", who, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
                        headers)

    def tool(self, who, name, args):
        code, body = self.rpc("tools/call", {"name": name, "arguments": args}, who)
        self.assertEqual(code, 200)
        return body["result"]["isError"], json.loads(body["result"]["content"][0]["text"])

    def routes(self, **kw):
        self.broker.set_route("personal", "work", "builder", **kw)
        self.broker.set_route("work", "personal", "home", **kw)

    def msg(self, **kw):
        return {"to_account": "work", "target_bot": "builder", "subject": "s", "body": "b", **kw}

    def wait(self, predicate):
        end = time.time() + 8
        while time.time() < end:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("timed out")


class AuthTests(Base):
    def test_healthz_open(self):
        self.assertEqual(self.req("/healthz")[0], 200)

    def test_every_other_endpoint_requires_token(self):
        for path, data in (("/api/v1/inbox", None), ("/api/v1/status/x", None), ("/api/v1/send", {}),
                           ("/api/v1/reply", {}), ("/api/v1/approve", {}), ("/mcp", {}), ("/mcp", None),
                           ("/", None), ("/nope", None)):
            self.assertEqual(self.req(path, data=data)[0], 401, path)
            self.assertEqual(self.req(path, data=data, headers={"X-Broker-Token": "wrong"})[0], 401, path)

    def test_bearer_accepted_and_bad_explicit_token_not_masked(self):
        good = {"Authorization": "Bearer " + self.tok["work"]}
        self.assertEqual(self.req("/api/v1/inbox", headers=good)[1]["account"], "work")
        self.assertEqual(self.req("/api/v1/inbox", headers={**good, "X-Broker-Token": "wrong"})[0], 401)

    def test_discovery_key_lists_but_cannot_act(self):
        h = {"Authorization": "Bearer " + self.disc}
        self.assertEqual(len(self.rpc("tools/list", who=None, headers=h)[1]["result"]["tools"]), 6)
        for name in ("broker_inbox", "broker_health", "broker_send"):
            r = self.rpc("tools/call", {"name": name, "arguments": {}}, None, h)[1]["result"]
            self.assertTrue(r["isError"])
        self.assertEqual(self.req("/api/v1/inbox", headers=h)[0], 401)
        # account token forwarded alongside the gateway key decides identity
        r = self.rpc("tools/call", {"name": "broker_inbox", "arguments": {}}, "work", h)[1]["result"]
        self.assertEqual(json.loads(r["content"][0]["text"])["account"], "work")

    def test_cannot_read_others(self):
        self.routes()
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        self.assertEqual(self.req("/api/v1/status/" + job, "other")[0], 404)
        self.assertEqual(self.req("/api/v1/inbox?account=work", "personal")[0], 403)

    def test_file_modes(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.broker.db_path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.tmp.name).st_mode), 0o700)
        with self.broker.db() as db:
            self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0], "wal")


class MCPTests(Base):
    def test_protocol(self):
        code, r = self.rpc("initialize", {"protocolVersion": "2025-03-26"})
        self.assertEqual(r["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(self.req("/mcp", "personal", {"jsonrpc": "2.0",
                                                       "method": "notifications/initialized"})[0], 202)
        self.assertEqual(self.rpc("ping")[1]["result"], {})
        self.assertEqual([t["name"] for t in self.rpc("tools/list")[1]["result"]["tools"]],
                         ["broker_send", "broker_reply", "broker_approve", "broker_status",
                          "broker_inbox", "broker_health"])
        self.assertEqual(self.rpc("bogus")[1]["error"]["code"], -32601)

    def test_tools(self):
        self.routes()
        err, job = self.tool("personal", "broker_send", self.msg())
        self.assertFalse(err)
        self.assertFalse(self.tool("work", "broker_status", {"job_id": job["job_id"]})[0])
        inbox = self.tool("work", "broker_inbox", {"account": "work"})[1]
        self.assertEqual(inbox["jobs"][0]["untrusted_origin"],
                         {"source_account": "personal", "classification": "public", "untrusted": True})
        self.assertTrue(self.tool("personal", "broker_health", {})[1]["ok"])
        self.assertTrue(self.tool("personal", "broker_send", self.msg(from_account="work"))[0])


class PolicyTests(Base):
    def test_caps(self):
        self.routes()
        send = lambda who, **kw: self.req("/api/v1/send", who, self.msg(**kw))[0]
        back = {"to_account": "personal", "target_bot": "home"}
        self.assertEqual(send("personal", classification="public"), 200)
        self.assertEqual(send("personal", classification="internal"), 200)
        self.assertEqual(send("personal", classification="confidential"), 403)
        self.assertEqual(send("work", **back), 200)
        self.assertEqual(send("work", classification="internal", **back), 403)
        self.assertEqual(send("work", classification="confidential", **back), 403)

    def test_reply_is_capped_too(self):
        self.routes()
        job = self.req("/api/v1/send", "personal", self.msg(classification="internal"))[1]["job_id"]
        r = self.req("/api/v1/reply", "work", {"job_id": job, "classification": "internal"})
        self.assertEqual(r[0], 403)

    def test_default_deny_and_cap_ceiling(self):
        self.assertEqual(self.req("/api/v1/send", "personal", self.msg())[0], 403)
        with self.assertRaises(server.BrokerError):
            self.broker.set_route("work", "personal", "x", max_classification="internal")

    def test_idempotency(self):
        self.routes()
        a = self.req("/api/v1/send", "personal", self.msg(idempotency_key="k"))[1]
        b = self.req("/api/v1/send", "personal", self.msg(idempotency_key="k"))[1]
        self.assertEqual(a["job_id"], b["job_id"])
        self.assertEqual(self.req("/api/v1/send", "personal", self.msg(idempotency_key="k", body="z"))[0], 409)

    def test_expiry(self):
        self.routes()
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        with self.broker.db() as db:
            db.execute("UPDATE jobs SET expires_at=1")
        self.assertEqual(self.req("/api/v1/status/" + job, "work")[1]["status"], "expired")
        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": job})[0], 409)


class CtlTests(Base):
    def ctl(self, *args):
        script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "broker-ctl")
        return subprocess.run([sys.executable, script, *args], capture_output=True, text=True, check=True,
                              env={**os.environ, "GROK_BROKER_DATA": self.tmp.name})

    def test_route_list_warns_without_return_webhook(self):
        self.broker.set_route("personal", "work", "builder", webhook_url=self.hook_url)
        self.broker.set_route("personal", "personal", "self")
        warning = "no work -> personal route with a webhook"
        out = self.ctl("route", "list")
        self.assertIn(warning, out.stderr)
        self.assertEqual(out.stderr.count("warning:"), 1)
        self.assertNotIn(self.hook_url, out.stdout + out.stderr)
        self.broker.set_route("work", "personal", "home")
        self.assertIn(warning, self.ctl("route", "list").stderr)
        self.broker.set_route("work", "personal", "home", webhook_url=self.hook_url)
        self.assertNotIn(warning, self.ctl("route", "list").stderr)


class FlowAndWebhookTests(Base):
    def check_signature(self, entry, bot_from, bot_to, bot):
        _, headers, raw = entry
        parts = dict(p.split("=") for p in headers["X-Broker-Signature"].split(","))
        with self.broker.db() as db:
            key = self.broker.route(db, bot_from, bot_to, bot)["signing_secret"]
        expect = hmac.new(key.encode(), parts["t"].encode() + b"." + raw, hashlib.sha256).hexdigest()
        self.assertTrue(hmac.compare_digest(expect, parts["v1"]))
        self.assertEqual(headers["X-Route-Auth"], "test-hook-value")
        self.assertEqual(json.loads(raw)["untrusted_origin"]["source_account"], bot_from)

    def test_approval_round_trip_with_signed_webhooks(self):
        self.routes(webhook_url=self.hook_url, webhook_auth_header="X-Route-Auth",
                    webhook_secret="test-hook-value")
        job = self.req("/api/v1/send", "personal", self.msg(reply_to_bot="home"))[1]["job_id"]
        status = lambda: self.req("/api/v1/status/" + job, "personal")[1]["status"]
        self.wait(lambda: status() == "delivered")
        self.check_signature(self.hook.seen[0], "personal", "work", "builder")

        err, r = self.tool("work", "broker_reply", {"job_id": job, "status": "waiting_approval", "plan": "p"})
        self.assertEqual(r["status"], "waiting_approval")
        self.wait(lambda: len(self.hook.seen) == 2)
        self.check_signature(self.hook.seen[1], "work", "personal", "home")
        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": job})[0], 409)
        self.assertEqual(self.req("/api/v1/approve", "work", {"job_id": job, "decision": "approve"})[0], 403)

        err, r = self.tool("personal", "broker_approve", {"job_id": job, "decision": "approve"})
        self.assertEqual(r["status"], "approved")
        self.wait(lambda: len(self.hook.seen) == 3)
        self.check_signature(self.hook.seen[2], "personal", "work", "builder")
        self.assertEqual(json.loads(self.hook.seen[2][2])["data"]["action"], "resume")

        self.assertEqual(self.req("/api/v1/reply", "work", {"job_id": job})[1]["status"], "completed")
        self.wait(lambda: len(self.hook.seen) == 4)

    def test_reject(self):
        self.routes()
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        self.req("/api/v1/reply", "work", {"job_id": job, "status": "waiting_approval", "plan": "p"})
        r = self.req("/api/v1/approve", "personal", {"job_id": job, "decision": "reject"})[1]
        self.assertEqual(r["status"], "rejected")

    def test_failed_delivery_and_no_redirect_follow(self):
        self.hook.code = 302
        self.routes(webhook_url=self.hook_url)
        job = self.req("/api/v1/send", "personal", self.msg())[1]["job_id"]
        self.wait(lambda: self.req("/api/v1/status/" + job, "personal")[1]["status"] == "failed")
        self.assertEqual({p for p, _, _ in self.hook.seen}, {"/"})
        self.assertEqual(len(self.hook.seen), 2)


if __name__ == "__main__":
    unittest.main()
