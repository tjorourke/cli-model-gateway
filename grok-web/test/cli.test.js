// End-to-end CLI checks that never reach a browser: each run gets its own temp GROK_WEB_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { modelMatches } from "../src/grok.js";
import { authLine } from "../src/cli.js";

const BIN = fileURLToPath(new URL("../bin/grok-web.js", import.meta.url));
const mode = (p) => fs.statSync(p).mode & 0o777;

function run(args, { input = "", home } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-cli-"));
  const dir = home || path.join(root, ".grok-web-cli");
  const r = spawnSync(process.execPath, [BIN, ...args], { input, encoding: "utf8", env: { ...process.env, HOME: root, GROK_WEB_HOME: dir }, timeout: 30000 });
  return { ...r, dir };
}

test("--help exits 0 and lists commands, options and exit codes", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const s of ["grok-web login", "grok-web status", "daemon start|stop|status", "--model", "--json", "--headed", "--timeout", "--no-daemon", "41"]) assert.ok(r.stdout.includes(s), s);
  assert.equal(run(["-h"]).stdout, r.stdout);
});

test("--version prints the package version", () => {
  const r = run(["--version"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^\d+\.\d+\.\d+\n$/);
});

test("status with nothing set up works without a browser and creates nothing", () => {
  const r = run(["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Auth: unknown/m);
  assert.match(r.stdout, /^Daemon: not running/m);
  assert.match(r.stdout, /^Profile: .* \(missing/m);
  assert.match(r.stdout, /^Usage log: .*\(0 entries/m);
  assert.equal(fs.existsSync(r.dir), false);
});

test("status --json", () => {
  const r = run(["status", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.profileExists, false);
  assert.equal(j.auth, null);
  assert.equal(j.daemon.running, false);
  assert.equal(j.usage.entries, 0);
  assert.equal(j.home, r.dir);
});

test("status shows relogin_required clearly and counts usage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-cli-"));
  const dir = path.join(root, "state");
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, "auth-state.json"), JSON.stringify({ status: "relogin_required", reason: "cloudflare_challenge", since: "2026-12-19T10:00:00.000Z", notified: false }));
  fs.writeFileSync(path.join(dir, "usage.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), ok: true }) + "\n" + JSON.stringify({ timestamp: new Date().toISOString(), ok: false }) + "\n");
  const r = run(["status"], { home: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Auth: RELOGIN REQUIRED \(cloudflare_challenge\) since 2026-12-19T10:00:00.000Z.*run 'grok-web login'/m);
  assert.match(r.stdout, /2 entries: 1 ok, 1 failed/);
  assert.equal(mode(dir), 0o700, "status tightens a loose state directory");
  const j = JSON.parse(run(["status", "--json"], { home: dir }).stdout);
  assert.equal(j.auth.status, "relogin_required");
  assert.equal(j.auth.reason, "cloudflare_challenge");
});

test("authLine wording", () => {
  assert.match(authLine({ status: "ok", lastOk: "2026-12-19T10:00:00.000Z" }), /^Auth: ok/);
  assert.match(authLine({ status: "relogin_required", reason: "signed_out", since: "X", notified: true }), /RELOGIN REQUIRED \(signed_out\).*alert sent/);
});

test("unknown option exits 2 (JSON error object with --json)", () => {
  const r = run(["--nope"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown option: --nope/);
  const j = run(["--json", "--nope"]);
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stdout), { ok: false, error: "usage", reason: "Unknown option: --nope" });
});

test("no prompt and empty stdin exits 2", () => {
  assert.equal(run([], { input: "" }).status, 2);
  assert.equal(run(["--timeout", "5"], { input: "  \n" }).status, 2);
});

test("prompt without a profile: exit 41, relogin message, auth-state.json written", () => {
  const r = run(["hello"]);
  assert.equal(r.status, 41);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /Run 'grok-web login'/);
  const file = path.join(r.dir, "auth-state.json");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.status, "relogin_required");
  assert.equal(s.reason, "no_profile");
  assert.equal(s.notified, false);
  assert.ok(!Number.isNaN(Date.parse(s.since)));
  assert.equal(mode(file), 0o600);
  assert.equal(mode(r.dir), 0o700);
});

test("piped prompt with --json and no profile: one JSON error object, exit 41, since/notified kept", () => {
  const first = run(["--json"], { input: "hello from stdin\n" });
  assert.equal(first.status, 41);
  assert.deepEqual(JSON.parse(first.stdout), { ok: false, error: "relogin_required", reason: "no_profile" });
  assert.equal(first.stderr, "");
  const file = path.join(first.dir, "auth-state.json");
  const before = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...before, notified: true }));
  const second = run(["--json", "again"], { home: first.dir });
  assert.equal(second.status, 41);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.since, before.since);
  assert.equal(after.notified, true);
});

test("daemon status and stop without a daemon", () => {
  const r = run(["daemon", "status"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Daemon: not running/);
  assert.match(r.stdout, /daemon\.sock/);
  assert.equal(run(["daemon", "restart"]).status, 2);
  assert.equal(run(["daemon", "start"]).status, 41, "no profile: start refuses rather than opening a browser");
});

test("daemon stop removes stale socket and PID files of a dead daemon", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-cli-"));
  fs.writeFileSync(path.join(dir, "daemon.pid"), JSON.stringify({ pid: 999999 }));
  fs.writeFileSync(path.join(dir, "daemon.sock"), "");
  const r = run(["daemon", "stop"], { home: dir });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /not running/);
  assert.equal(fs.existsSync(path.join(dir, "daemon.pid")), false);
  assert.equal(fs.existsSync(path.join(dir, "daemon.sock")), false);
});

test("modelMatches is forgiving about case, spaces and punctuation", () => {
  assert.equal(modelMatches("grok 4", "Grok 4"), true);
  assert.equal(modelMatches("grok-4", "Grok 4 Fast"), true);
  assert.equal(modelMatches("expert", "Expert"), true);
  assert.equal(modelMatches("heavy", "Grok 4 Fast"), false);
  assert.equal(modelMatches("", "Grok 4"), false);
  assert.equal(modelMatches("grok", null), false);
});
