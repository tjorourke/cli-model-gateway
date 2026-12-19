import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/gemini-web.js", import.meta.url));

function run(args, { input, env } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-home-"));
  const r = spawnSync(process.execPath, [BIN, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, HOME: home, GEMINI_WEB_PROFILE: path.join(home, ".gemini-web-profile"), GEMINI_WEB_STATE: path.join(home, ".gemini-web-cli"), ...env },
    timeout: 30000,
  });
  return { ...r, home };
}

test("--help exits 0 and lists commands", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const s of ["gemini-web login", "gemini-web status", "--model", "--file", "--json", "--headed", "--timeout"]) assert.ok(r.stdout.includes(s), s);
});

test("status with no profile and no log", () => {
  const r = run(["status"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Profile: .* \(missing/);
  assert.match(r.stdout, /Pro prompts in the last 4 hours: 0 \/ 25/);
  assert.match(r.stdout, /Thinking prompts today: 0 \/ 300/);
});

test("status --json", () => {
  const r = run(["status", "--json"]);
  assert.equal(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.profileExists, false);
  assert.equal(j.proLast4h, 0);
});

test("status counts entries from the usage log", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-home-"));
  fs.mkdirSync(path.join(home, ".gemini-web-cli"));
  const ts = new Date().toISOString();
  fs.writeFileSync(path.join(home, ".gemini-web-cli", "usage.jsonl"),
    JSON.stringify({ timestamp: ts, mode: "pro", ok: true }) + "\n" + JSON.stringify({ timestamp: ts, mode: "thinking", ok: true }) + "\n");
  const r = spawnSync(process.execPath, [BIN, "status"], { encoding: "utf8", env: { ...process.env, HOME: home, GEMINI_WEB_PROFILE: path.join(home, "p"), GEMINI_WEB_STATE: path.join(home, ".gemini-web-cli") } });
  assert.match(r.stdout, /Pro prompts in the last 4 hours: 1 \/ 25/);
  assert.match(r.stdout, /Thinking prompts today: 1 \/ 300/);
});

test("unknown option exits 2", () => {
  const r = run(["--nope"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown option/);
});

test("no prompt and no stdin exits 2", () => {
  const r = run([], { input: "" });
  assert.equal(r.status, 2);
});

test("piped prompt without a profile exits 3 with the not-signed-in message", () => {
  const r = run([], { input: "hello from stdin\n" });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /Not signed in to gemini\.google\.com — run 'gemini-web login' first\./);
});

test("--file pointing at a missing file exits 2 before launching a browser", () => {
  const r = run(["--file", "/nonexistent/file.txt", "hi"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /File not found/);
});
