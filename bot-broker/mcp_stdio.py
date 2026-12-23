#!/usr/bin/env python3
"""bot-broker-mcp-stdio: newline-delimited JSON-RPC on stdio, proxied to the broker's /mcp.

Env: BOT_BROKER_URL (or GROK_BROKER_URL; default http://127.0.0.1:18797),
     BOT_BROKER_TOKEN (or GROK_BROKER_TOKEN). The token is never printed.
"""
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_URL = "http://127.0.0.1:18797"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def env(name):
    return os.environ.get("BOT_BROKER_" + name) or os.environ.get("GROK_BROKER_" + name) or ""


def endpoint(base):
    base = (base or DEFAULT_URL).rstrip("/")
    return base if base.endswith("/mcp") else base + "/mcp"


class Proxy:
    def __init__(self, url, token, timeout=60):
        self.url, self.token, self.timeout = url, token, timeout
        self.session = {}

    def forward(self, line):
        """One input line -> list of messages to write."""
        try:
            message = json.loads(line)
        except (ValueError, RecursionError):
            return [{"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}]
        if not isinstance(message, dict):
            return [{"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "invalid request"}}]
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                   "User-Agent": "bot-broker-mcp-stdio", **self.session}
        if self.token:
            headers["X-Broker-Token"] = self.token
        try:
            request = urllib.request.Request(self.url, data=json.dumps(message).encode(), headers=headers,
                                             method="POST")
            with urllib.request.build_opener(_NoRedirect).open(request, timeout=self.timeout) as res:
                if res.headers.get("mcp-session-id"):
                    self.session["mcp-session-id"] = res.headers["mcp-session-id"]
                text = res.read().decode()
                events = "text/event-stream" in res.headers.get("Content-Type", "")
            if not text.strip():
                return []
            if events:
                return [json.loads(row[5:]) for row in text.splitlines()
                        if row.startswith("data:") and row[5:].strip()]
            return [json.loads(text)]
        except urllib.error.HTTPError as exc:
            reason = f"broker HTTP {exc.code}"
        except Exception as exc:  # never include the URL or headers
            reason = f"broker request failed: {type(exc).__name__}"
        print(reason, file=sys.stderr, flush=True)
        if "id" in message and "method" in message:
            return [{"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32000, "message": reason}}]
        return []


def main():
    proxy = Proxy(endpoint(env("URL")), env("TOKEN"))
    for line in sys.stdin:
        if not line.strip():
            continue
        for reply in proxy.forward(line):
            sys.stdout.write(json.dumps(reply) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
