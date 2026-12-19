import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, UsageError } from "../src/args.js";
import { modeMatches } from "../src/gemini.js";

const BIN = fileURLToPath(new URL("../bin/gemini-web.js", import.meta.url));

function run(args, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-daemon-"));
  const state = path.join(home, ".gemini-web-cli");
  const r = spawnSync(process.execPath, [BIN, ...args], {
    input: "",
    encoding: "utf8",
    env: { ...process.env, HOME: home, GEMINI_WEB_PROFILE: path.join(home, ".gemini-web-profile"), GEMINI_WEB_STATE: state, ...env },
    timeout: 30000,
  });
  return { ...r, home, state };
}

test("enterprise model names are accepted case-insensitively", () => {
  for (const m of ["auto", "Neon", "HYDROGEN", "carbon", "fast", "thinking", "pro"]) {
    assert.equal(parseArgs(["--model", m, "x"]).model, m.toLowerCase());
  }
  assert.throws(() => parseArgs(["--model", "ultra", "x"]), UsageError);
});

test("daemon subcommands and --no-daemon", () => {
  assert.equal(parseArgs(["daemon"]).daemonAction, "status");
  assert.equal(parseArgs(["daemon", "start"]).daemonAction, "start");
  assert.equal(parseArgs(["daemon", "stop"]).daemonAction, "stop");
  assert.equal(parseArgs(["daemon", "status"]).daemonAction, "status");
  assert.throws(() => parseArgs(["daemon", "restart"]), UsageError);
  assert.equal(parseArgs(["--no-daemon", "x"]).daemon, false);
  assert.equal(parseArgs(["x"]).daemon, true);
  assert.equal(parseArgs(["--", "daemon"]).prompt, "daemon");
});

test("modeMatches maps consumer and enterprise labels", () => {
  assert.equal(modeMatches("fast", "Fast"), true);
  assert.equal(modeMatches("fast", "Gemini 4 Hydrogen"), true);
  assert.equal(modeMatches("thinking", "Gemini 4 Neon"), true);
  assert.equal(modeMatches("pro", "Gemini 4 Carbon"), true);
  assert.equal(modeMatches("carbon", "Gemini 4 Carbon"), true);
  assert.equal(modeMatches("neon", "Gemini 4 Carbon"), false);
  assert.equal(modeMatches("auto", "Auto"), true);
  assert.equal(modeMatches("pro", "Fast"), false);
});

test("daemon status when not running", () => {
  const r = run(["daemon", "status"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Daemon: not running/);
});

test("daemon stop removes stale socket and PID files of a dead daemon", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-daemon-"));
  const state = path.join(home, ".gemini-web-cli");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "daemon.pid"), JSON.stringify({ pid: 999999 }));
  fs.writeFileSync(path.join(state, "daemon.sock"), "");
  const env = { ...process.env, HOME: home, GEMINI_WEB_PROFILE: path.join(home, "p"), GEMINI_WEB_STATE: state };
  const r = spawnSync(process.execPath, [BIN, "daemon", "stop"], { encoding: "utf8", env, timeout: 30000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /not running/);
  assert.equal(fs.existsSync(path.join(state, "daemon.pid")), false);
  assert.equal(fs.existsSync(path.join(state, "daemon.sock")), false);
});

test("status reports the daemon state", () => {
  const r = run(["status"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Daemon: not running/);
});
