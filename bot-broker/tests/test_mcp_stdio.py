import json
import os
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_broker  # noqa: E402

import mcp_stdio  # noqa: E402

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "mcp_stdio.py")


def rpc(method, ident=1, **params):
    message = {"jsonrpc": "2.0", "method": method, "params": params}
    if ident is not None:
        message["id"] = ident
    return json.dumps(message)


class StdioTests(test_broker.Base):
    def run_proxy(self, lines, token, prefix="BOT", url=None):
        env = {k: v for k, v in os.environ.items() if "_BROKER_" not in k}
        env.update({f"{prefix}_BROKER_URL": url or self.url, f"{prefix}_BROKER_TOKEN": token})
        r = subprocess.run([sys.executable, SCRIPT], input="\n".join(lines) + "\n", env=env,
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn(token, r.stdout + r.stderr)
        return [json.loads(x) for x in r.stdout.splitlines()]

    def test_session(self):
        out = self.run_proxy([rpc("initialize", 1, protocolVersion="2025-06-18"),
                              rpc("notifications/initialized", None), "",
                              rpc("tools/list", 2),
                              rpc("tools/call", 3, name="broker_inbox", arguments={})], self.tok["work"])
        self.assertEqual([m["id"] for m in out], [1, 2, 3])
        self.assertEqual(out[0]["result"]["serverInfo"]["name"], "bot-broker")
        self.assertEqual(len(out[1]["result"]["tools"]), 10)
        self.assertEqual(json.loads(out[2]["result"]["content"][0]["text"])["account"], "work")

    def test_legacy_env_names(self):
        out = self.run_proxy([rpc("ping")], self.tok["work"], prefix="GROK")
        self.assertEqual(out[0]["result"], {})

    def test_errors(self):
        out = self.run_proxy(["not json", "[1]", rpc("ping", 9), rpc("notifications/x", None)], "wrong-token")
        self.assertEqual([m["error"]["code"] for m in out], [-32700, -32600, -32000])
        self.assertEqual((out[2]["id"], out[2]["error"]["message"]), (9, "broker HTTP 401"))

    def test_unreachable(self):
        out = self.run_proxy([rpc("ping")], "t0ken-x", url="http://127.0.0.1:1")
        self.assertIn("broker request failed", out[0]["error"]["message"])

    def test_endpoint(self):
        self.assertEqual(mcp_stdio.endpoint(""), "http://127.0.0.1:18797/mcp")
        self.assertEqual(mcp_stdio.endpoint("https://h:8450/mcp/"), "https://h:8450/mcp")


if __name__ == "__main__":
    unittest.main()
