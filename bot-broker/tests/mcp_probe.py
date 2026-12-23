#!/usr/bin/env python3
"""Probe an MCP Streamable HTTP endpoint. Usage: mcp_probe.py URL [--account NAME] [--call TOOL JSON]...
Reads the account token from tokens.local; never prints it."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
import server  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("url")
p.add_argument("--account")
p.add_argument("--call", nargs=2, action="append", default=[])
a = p.parse_args()
session = {}


def rpc(method, params=None, note=False):
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "User-Agent": "mcp-probe/1.0", **session}
    if a.account:
        headers["X-Broker-Token"] = server.read_tokens(server.data_dir())[a.account]
    body = {"jsonrpc": "2.0", "method": method, "params": params or {}}
    if not note:
        body["id"] = 1
    req = urllib.request.Request(a.url, data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=40) as res:
            if res.headers.get("mcp-session-id"):
                session["mcp-session-id"] = res.headers["mcp-session-id"]
            text = res.read().decode()
    except urllib.error.HTTPError as exc:
        return {"http_error": exc.code, "detail": exc.read().decode(errors="replace")[:200]}
    for line in text.splitlines():
        if line.startswith("data:") and line[5:].strip():
            return json.loads(line[5:])
    return json.loads(text) if text.strip() else None


init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                          "clientInfo": {"name": "probe", "version": "1"}})
if "result" not in (init or {}):
    sys.exit(f"initialize failed: {init}")
rpc("notifications/initialized", note=True)
listed = rpc("tools/list")
names = [t["name"] for t in listed.get("result", {}).get("tools", [])]
print(f"{len(names)} tools:", " ".join(sorted(names)) if names else listed)
for tool, args in a.call:
    out = rpc("tools/call", {"name": tool, "arguments": json.loads(args)})
    res = out.get("result", out)
    print(f"CALL {tool} isError={res.get('isError', False)}:", json.dumps(res.get("content", res))[:500])
