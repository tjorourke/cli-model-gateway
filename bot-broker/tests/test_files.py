import base64
import hashlib
import json
import os
import stat
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_broker  # noqa: E402

server = test_broker.server
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(ROOT, "bin", "broker-cli")
PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(256))
PDF = b"%PDF-1.4\n%test\n%%EOF\n"


class FileBase(test_broker.Base):
    def setUp(self):
        super().setUp()
        self.routes()

    def raw(self, method, path, who=None, data=None, content_type=None):
        headers = {}
        if who:
            headers["X-Broker-Token"] = self.tok[who]
        if content_type:
            headers["Content-Type"] = content_type
        request = urllib.request.Request(self.url + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=20) as res:
                return res.status, res.headers, res.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers, exc.read()

    def upload(self, data=PNG, who="personal", to="work", filename="a.png", **extra):
        query = urllib.parse.urlencode({"to_account": to, "filename": filename, **extra})
        code, _, body = self.raw("POST", "/api/v1/files?" + query, who, data, "application/octet-stream")
        return code, json.loads(body)

    def ok_upload(self, **kw):
        code, body = self.upload(**kw)
        self.assertEqual(code, 201, body)
        return body["file_id"]

    def get(self, file_id, who="work", suffix=""):
        return self.raw("GET", f"/api/v1/files/{file_id}{suffix}", who)

    def stored(self):
        return sorted(os.listdir(self.broker.files_dir))


class TransferTests(FileBase):
    def test_upload_attach_download_then_gone(self):
        self.routes(webhook_url=self.hook_url)
        code, meta = self.upload(mime_type="image/png")
        self.assertEqual(code, 201)
        file_id = meta["file_id"]
        self.assertEqual((meta["filename"], meta["mime_type"], meta["size_bytes"], meta["sha256"],
                          meta["delete_after_download"]),
                         ("a.png", "image/png", len(PNG), hashlib.sha256(PNG).hexdigest(), True))
        self.assertAlmostEqual(meta["expires_at"] - time.time(), 86400, delta=30)
        self.assertEqual(self.stored(), [file_id])
        self.assertEqual(stat.S_IMODE(os.stat(self.broker.file_path(file_id)).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.broker.files_dir).st_mode), 0o700)

        code, job = self.req("/api/v1/send", "personal", self.msg(attachments=[file_id]))
        self.assertEqual(code, 200)
        self.assertEqual(job["request"]["attachments"][0]["file_id"], file_id)
        self.wait(lambda: self.hook.seen)
        self.assertEqual(json.loads(self.hook.seen[0][2])["data"]["attachments"][0]["sha256"], meta["sha256"])

        code, headers, body = self.get(file_id)
        self.assertEqual((code, body), (200, PNG))
        self.assertEqual(headers["Content-Type"], "image/png")
        self.assertIn('filename="a.png"', headers["Content-Disposition"])
        self.assertEqual(headers["X-Broker-File-Deleted"], "true")
        self.assertEqual(self.stored(), [])
        self.assertEqual(self.get(file_id)[0], 410)
        self.assertEqual(self.get(file_id, "personal")[0], 410)
        self.assertEqual(json.loads(self.get(file_id, suffix="/meta")[2])["status"], "consumed")

    def test_sender_read_and_meta_do_not_consume(self):
        file_id = self.ok_upload()
        self.assertEqual(self.get(file_id, suffix="/meta")[0], 200)
        code, headers, _ = self.get(file_id, "personal")
        self.assertEqual((code, headers["X-Broker-File-Deleted"]), (200, "false"))
        self.assertEqual(self.get(file_id, "personal", "?consume=true")[1]["X-Broker-File-Deleted"], "true")
        self.assertEqual(self.get(file_id)[0], 410)

    def test_keep(self):
        file_id = self.ok_upload(delete_after_download="false")
        for _ in range(2):
            code, headers, body = self.get(file_id)
            self.assertEqual((code, body, headers["X-Broker-File-Deleted"]), (200, PNG, "false"))
        self.assertEqual(self.stored(), [file_id])

    def test_concurrent_downloads_have_one_winner(self):
        file_id = self.ok_upload()
        codes = []
        threads = [threading.Thread(target=lambda: codes.append(self.get(file_id)[0])) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(codes), [200] + [410] * 5)

    def test_delete_is_idempotent(self):
        for who in ("personal", "work"):
            file_id = self.ok_upload()
            for _ in range(2):
                code, _, body = self.raw("DELETE", "/api/v1/files/" + file_id, who)
                self.assertEqual((code, json.loads(body)["status"]), (200, "deleted"))
            self.assertEqual(self.get(file_id)[0], 410)
        self.assertEqual(self.stored(), [])

    def test_access_and_traversal(self):
        file_id = self.ok_upload()
        for method, suffix in (("GET", ""), ("GET", "/meta"), ("DELETE", "")):
            self.assertEqual(self.raw(method, f"/api/v1/files/{file_id}{suffix}", "other")[0], 404)
            self.assertEqual(self.raw(method, f"/api/v1/files/{file_id}{suffix}")[0], 401)
        self.assertEqual(self.raw("GET", "/api/v1/files/" + file_id, None)[0], 401)
        for bad in ("file_" + "0" * 32, "..%2Fbroker.db", "../broker.db", "..", "file_../../x", "tokens.local"):
            self.assertEqual(self.get(bad)[0], 404, bad)
            self.assertEqual(self.raw("DELETE", "/api/v1/files/" + bad, "work")[0], 404, bad)
        code, meta = self.upload(filename="../../etc/pa\r\nss\"wd")
        self.assertEqual((code, meta["filename"]), (201, 'pass"wd'))
        self.assertIn('filename="pass_wd"', self.get(meta["file_id"])[1]["Content-Disposition"])
        self.assertEqual(self.upload(filename="..")[0], 400)
        self.assertEqual(self.upload(mime_type="text/plain\r\nX: y")[0], 400)

    def test_classification(self):
        self.assertEqual(self.upload(classification="public")[0], 201)
        self.assertEqual(self.upload(classification="internal")[0], 201)
        self.assertEqual(self.upload(classification="confidential")[0], 403)
        back = {"who": "work", "to": "personal"}
        self.assertEqual(self.upload(**back)[0], 201)
        self.assertEqual(self.upload(classification="internal", **back)[0], 403)
        self.assertEqual(self.upload(classification="confidential", **back)[0], 403)
        self.assertEqual(self.upload(classification="secret")[0], 400)
        self.assertEqual(self.upload(to="other")[0], 403)  # no route
        self.broker.set_route("personal", "work", "builder", max_classification="public")
        self.assertEqual(self.upload(classification="internal")[0], 403)

    def test_attachment_checks(self):
        mine = self.ok_upload(classification="internal")
        theirs = self.ok_upload(who="work", to="personal")
        send = lambda who="personal", **kw: self.req("/api/v1/send", who, self.msg(**kw))[0]
        self.assertEqual(send(attachments=[theirs]), 403)  # not the sender's upload
        self.broker.set_route("personal", "other", "x")
        self.assertEqual(send(to_account="other", target_bot="x", attachments=[mine]), 403)
        self.assertEqual(send(attachments=["file_" + "0" * 32]), 404)
        self.assertEqual(send(attachments=mine), 400)
        self.assertEqual(send(attachments=[mine, mine]), 400)
        self.broker.set_route("personal", "work", "narrow", max_classification="public")
        self.assertEqual(send(target_bot="narrow", attachments=[mine]), 403)
        self.get(mine)
        self.assertEqual(send(attachments=[mine]), 410)

    def test_idempotent_send_survives_consumption(self):
        file_id = self.ok_upload()
        msg = self.msg(attachments=[file_id], idempotency_key="k")
        first = self.req("/api/v1/send", "personal", msg)[1]
        self.get(file_id)
        again = self.req("/api/v1/send", "personal", msg)[1]
        self.assertEqual((again["job_id"], again["duplicate"]), (first["job_id"], True))

    def test_reply_attachment(self):
        self.routes(webhook_url=self.hook_url)
        job = self.req("/api/v1/send", "personal", self.msg(reply_to_bot="home"))[1]["job_id"]
        file_id = self.ok_upload(who="work", to="personal", data=PDF, filename="r.pdf")
        code, reply = self.req("/api/v1/reply", "work", {"job_id": job, "attachments": [file_id]})
        self.assertEqual(code, 200)
        self.assertEqual(reply["reply"]["attachments"][0]["mime_type"], "application/pdf")
        self.wait(lambda: len(self.hook.seen) == 2)
        self.assertTrue(any(json.loads(raw)["data"].get("attachments") for _, _, raw in self.hook.seen))
        self.assertEqual(self.get(file_id, "personal")[2], PDF)

    def test_json_and_multipart_uploads(self):
        body = {"to_account": "work", "filename": "d.pdf", "content_base64": base64.b64encode(PDF).decode(),
                "delete_after_download": False, "ttl_seconds": 60}
        code, meta = self.req("/api/v1/files", "personal", body)
        self.assertEqual((code, meta["mime_type"], meta["delete_after_download"]), (201, "application/pdf", False))
        self.assertEqual(self.get(meta["file_id"])[2], PDF)
        self.assertEqual(self.req("/api/v1/files", "personal", {**body, "content_base64": "***"})[0], 400)
        self.assertEqual(self.req("/api/v1/files", "personal", {**body, "ttl_seconds": 10 ** 9})[0], 400)

        part = lambda head, value: b"--bb\r\nContent-Disposition: form-data; " + head + b"\r\n\r\n" + value + b"\r\n"
        form = (part(b'name="to_account"', b"work") + part(b'name="delete_after_download"', b"false")
                + part(b'name="file"; filename="m.png"\r\nContent-Type: image/png', PNG) + b"--bb--\r\n")
        code, _, raw = self.raw("POST", "/api/v1/files", "personal", form, "multipart/form-data; boundary=bb")
        meta = json.loads(raw)
        self.assertEqual((code, meta["filename"], meta["mime_type"], meta["delete_after_download"]),
                         (201, "m.png", "image/png", False))
        self.assertEqual(self.get(meta["file_id"])[2], PNG)

    def test_size_limit(self):
        self.assertEqual(server.MAX_FILE, 25 * 1024 * 1024)
        self.assertEqual(self.upload(data=b"x" * server.MAX_FILE)[0], 201)
        self.assertEqual(self.upload(data=b"x" * (server.MAX_FILE + 1))[0], 413)
        body = {"to_account": "work", "filename": "big",
                "content_base64": base64.b64encode(b"x" * (server.MAX_FILE + 1)).decode()}
        self.assertEqual(self.req("/api/v1/files", "personal", body)[0], 413)
        self.assertEqual(self.upload(data=b"")[0], 400)
        self.assertEqual(len(self.stored()), 1)
        # the larger limit is for uploads only
        big = self.msg(body="x" * (server.MAX_BODY + 1))
        self.assertEqual(self.req("/api/v1/send", "personal", big)[0], 413)
        call = {"name": "broker_send", "arguments": big}
        self.assertEqual(self.rpc("tools/call", call)[0], 413)

    def test_ttl_expiry_and_background_sweep(self):
        file_id = self.ok_upload(ttl_seconds=60)
        kept = self.ok_upload()
        with self.broker.db() as db:
            db.execute("UPDATE files SET expires_at=1 WHERE file_id=?", (file_id,))
        self.broker.sweep_seconds = 0.05
        sweeper = threading.Thread(target=self.broker._sweeper, daemon=True)
        sweeper.start()
        self.wait(lambda: self.stored() == [kept])
        self.assertEqual(self.get(file_id)[0], 410)
        self.assertEqual(json.loads(self.get(file_id, suffix="/meta")[2])["status"], "expired")
        self.assertEqual(server.SWEEP_SECONDS, 60)

    def test_expired_file_is_refused_before_the_sweep(self):
        file_id = self.ok_upload()
        with self.broker.db() as db:
            db.execute("UPDATE files SET expires_at=1")
        self.assertEqual(self.get(file_id)[0], 410)
        self.assertEqual(self.stored(), [])

    def test_orphans_removed_only_when_old(self):
        old, new = (self.broker.file_path("file_" + c * 32) for c in "ab")
        for path in (old, new):
            open(path, "wb").close()
        os.utime(old, (1, 1))
        self.broker.sweep_orphans()
        self.assertEqual(self.stored(), [os.path.basename(new)])


class MCPFileTests(FileBase):
    def call(self, who, name, args):
        code, body = self.rpc("tools/call", {"name": name, "arguments": args}, who)
        self.assertEqual(code, 200)
        return body["result"]

    def put(self, data=PNG, filename="a.png", **extra):
        result = self.call("personal", "broker_upload_file",
                           {"to_account": "work", "filename": filename,
                            "content_base64": base64.b64encode(data).decode(), **extra})
        self.assertFalse(result["isError"], result)
        return json.loads(result["content"][0]["text"])["file_id"]

    def test_inline_image_block_consumes(self):
        file_id = self.put()
        result = self.call("work", "broker_get_file", {"file_id": file_id})
        text, image = result["content"]
        self.assertEqual((image["type"], image["mimeType"], base64.b64decode(image["data"])),
                         ("image", "image/png", PNG))
        meta = json.loads(text["text"])
        self.assertTrue(meta["deleted_after_this_read"])
        self.assertNotIn("_image", meta)
        self.assertEqual(self.stored(), [])
        again = self.call("work", "broker_get_file", {"file_id": file_id})
        self.assertEqual((again["isError"], json.loads(again["content"][0]["text"])["code"]), (True, 410))

    def test_keep_and_sender_read(self):
        file_id = self.put(delete_after_download=False)
        for who in ("work", "work", "personal"):
            self.assertEqual(len(self.call(who, "broker_get_file", {"file_id": file_id})["content"]), 2)
        file_id = self.put()
        self.call("personal", "broker_get_file", {"file_id": file_id})
        self.assertIn(file_id, self.stored())

    def test_non_inlined_files_are_not_consumed(self):
        for data, name in ((PDF, "a.pdf"), (b"<svg/>", "a.svg"), (b"x" * (server.MAX_INLINE_IMAGE + 1), "big.png")):
            file_id = self.put(data, name)
            content = self.call("work", "broker_get_file", {"file_id": file_id})["content"]
            self.assertEqual(len(content), 1, name)
            self.assertFalse(json.loads(content[0]["text"])["deleted_after_this_read"])
            self.assertEqual(self.get(file_id)[2], data)

    def test_configured_inline_limit(self):
        server.write_private(os.path.join(self.tmp.name, "config.json"),
                             json.dumps({"max_inline_image_bytes": len(PNG) - 1}))
        file_id = self.put()
        self.assertEqual(len(self.call("work", "broker_get_file", {"file_id": file_id})["content"]), 1)
        self.assertIn(file_id, self.stored())

    def test_delete_and_attach(self):
        file_id = self.put()
        sent = self.call("personal", "broker_send", self.msg(attachments=[file_id]))
        self.assertFalse(sent["isError"])
        self.assertEqual(json.loads(self.call("work", "broker_delete_file", {"file_id": file_id})
                                    ["content"][0]["text"])["status"], "deleted")
        self.assertEqual(self.stored(), [])


class CLITests(FileBase):
    def cli(self, who, *args, ok=True):
        env = {k: v for k, v in os.environ.items() if "_BROKER_" not in k}
        env.update({"BOT_BROKER_URL": self.url, "BOT_BROKER_TOKEN": self.tok[who]})
        r = subprocess.run([sys.executable, CLI, *args], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode == 0, ok, r.stderr)
        self.assertNotIn(self.tok[who], r.stdout + r.stderr)
        return json.loads(r.stdout) if ok else r.stderr

    def test_upload_send_reply_download_delete(self):
        source, target = os.path.join(self.tmp.name, "in.pdf"), os.path.join(self.tmp.name, "out.pdf")
        with open(source, "wb") as fh:
            fh.write(PDF)
        first = self.cli("personal", "upload", source, "--to", "work", "--classification", "internal")
        second = self.cli("personal", "upload", source, "--to", "work", "--keep", "--ttl", "120")
        self.assertEqual((first["mime_type"], first["delete_after_download"], second["delete_after_download"]),
                         ("application/pdf", True, False))
        job = self.cli("personal", "send", "--to", "work", "--bot", "builder", "--subject", "s", "--body", "b",
                       "--attach", first["file_id"], "--attach", second["file_id"])
        self.assertEqual(len(job["request"]["attachments"]), 2)
        back = self.cli("work", "upload", source, "--to", "personal")
        reply = self.cli("work", "reply", job["job_id"], "--attach", back["file_id"])
        self.assertEqual(reply["reply"]["attachments"][0]["file_id"], back["file_id"])

        # an unwritable destination must not burn the file
        self.cli("work", "download", first["file_id"], "-o", self.tmp.name + "/none/x", ok=False)
        self.cli("work", "download", first["file_id"], "-o", self.tmp.name, ok=False)
        got = self.cli("work", "download", first["file_id"], "-o", target)
        with open(target, "rb") as fh:
            self.assertEqual(fh.read(), PDF)
        self.assertTrue(got["deleted_on_broker"])
        self.assertIn("410", self.cli("work", "download", first["file_id"], "-o", target, ok=False))
        with open(target, "rb") as fh:
            self.assertEqual(fh.read(), PDF)  # failed download leaves the earlier copy alone
        self.assertEqual(self.cli("personal", "delete", second["file_id"])["status"], "deleted")
        self.assertFalse([n for n in os.listdir(self.tmp.name) if n.startswith(".broker-")])


if __name__ == "__main__":
    unittest.main()
