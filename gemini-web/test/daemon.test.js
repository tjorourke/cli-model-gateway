import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, UsageError } from "../src/args.js";
import { modeMatches, clearComposer } from "../src/gemini.js";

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

// ---- Round 2: a stand-in daemon on the Unix socket, so no browser is needed ----

import net from "node:net";
import { spawn } from "node:child_process";
import { createPromptQueue, isDaemonPid } from "../src/daemon.js";

/** Start a fake daemon. onPrompt(msg, sock) decides what happens to a prompt request. */
async function fakeDaemon(onPrompt) {
  // Short path: Unix socket paths are limited to about 100 characters.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-"));
  const state = path.join(home, "s");
  const profile = path.join(home, "p");
  fs.mkdirSync(state);
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, "marker"), ""); // the profile must look signed in
  const prompts = [];
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = JSON.parse(buf.slice(0, nl));
      if (msg.type === "ping") { sock.end(JSON.stringify({ ok: true, pid: process.pid }) + "\n"); return; }
      if (msg.type === "status") { sock.end(JSON.stringify({ ok: true, pid: process.pid }) + "\n"); return; }
      prompts.push(msg);
      onPrompt(msg, sock);
    });
  });
  await new Promise((resolve) => server.listen(path.join(state, "daemon.sock"), resolve));
  const cli = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, GEMINI_WEB_PROFILE: profile, GEMINI_WEB_STATE: state },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const close = () => new Promise((resolve) => server.close(() => { fs.rmSync(home, { recursive: true, force: true }); resolve(); }));
  return { prompts, cli, close, state };
}

const answer = (extra) => (msg, sock) => sock.end(JSON.stringify({ ok: true, response: "hi", model: msg.model, durationMs: 1, timestamp: "t", ...extra }) + "\n");

test("--json through the daemon reports activeMode, the mode read from the page", async () => {
  const d = await fakeDaemon(answer({ model: "Gemini 4 Carbon", activeMode: "Gemini 4 Carbon" }));
  try {
    const r = await d.cli(["--model", "carbon", "--json", "--timeout", "100", "hello"]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.activeMode, "Gemini 4 Carbon");
    assert.equal(j.model, "Gemini 4 Carbon");
    assert.equal(j.response, "hi");
    assert.equal(d.prompts.length, 1);
    assert.equal(d.prompts[0].timeoutSec, 100);
  } finally { await d.close(); }
});

test("--json through the daemon: activeMode is null when the page label is unknown", async () => {
  // "model" falls back to the requested name, which is why the bridge checks activeMode.
  for (const extra of [{ model: "carbon", activeMode: null }, { model: "carbon" } /* older daemon */]) {
    const d = await fakeDaemon(answer(extra));
    try {
      const r = await d.cli(["--model", "carbon", "--json", "hello"]);
      assert.equal(r.status, 0, r.stderr);
      const j = JSON.parse(r.stdout);
      assert.equal(j.model, "carbon");
      assert.ok(Object.hasOwn(j, "activeMode"));
      assert.equal(j.activeMode, null);
    } finally { await d.close(); }
  }
});

test("a prompt is not sent again when the daemon drops the connection mid-prompt", async () => {
  const d = await fakeDaemon((msg, sock) => sock.destroy());
  try {
    const r = await d.cli(["--json", "hello"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /daemon closed the connection/);
    assert.equal(r.stdout, "");
    assert.equal(d.prompts.length, 1, "the prompt must reach the daemon exactly once");
  } finally { await d.close(); }
});

test("a daemon error reply keeps its exit code and is not retried", async () => {
  const d = await fakeDaemon((msg, sock) => sock.end(JSON.stringify({ ok: false, error: { message: "Timed out waiting for the Gemini reply", code: 4 } }) + "\n"));
  try {
    const r = await d.cli(["--json", "hello"]);
    assert.equal(r.status, 4);
    assert.equal(d.prompts.length, 1);
  } finally { await d.close(); }
});

test("createPromptQueue runs prompts one at a time and skips those whose client has gone", async () => {
  const events = [];
  let skipped = 0;
  const q = createPromptQueue({ onSkip: () => { skipped++; } });
  let release;
  const first = q.push(() => new Promise((resolve) => { events.push("first"); release = resolve; }));
  let gone = false;
  q.push(() => { events.push("abandoned"); }, () => gone);
  const last = q.push(() => { events.push("third"); }, () => false);
  assert.equal(q.depth, 3);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["first"], "strictly one at a time");
  gone = true; // the client hangs up while its prompt is still queued
  release();
  await first;
  await last;
  assert.deepEqual(events, ["first", "third"]);
  assert.equal(skipped, 1);
  assert.equal(q.depth, 0);
});

test("createPromptQueue keeps going after a failing task", async () => {
  const errors = [];
  const q = createPromptQueue({ onError: (e) => errors.push(e.message) });
  q.push(() => { throw new Error("boom"); });
  let ran = false;
  await q.push(() => { ran = true; });
  assert.equal(ran, true);
  assert.deepEqual(errors, ["boom"]);
  assert.equal(q.depth, 0);
});

test("isDaemonPid only accepts a process running 'gemini-web.js daemon run'", () => {
  assert.equal(isDaemonPid(process.pid), false); // the test runner
  assert.equal(isDaemonPid(999999), false);
  assert.equal(isDaemonPid(-1), false);
  assert.equal(isDaemonPid(null), false);
});

test("daemon stop does not signal an unrelated process that reused the daemon's PID", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gw-daemon-"));
  const state = path.join(home, ".gemini-web-cli");
  fs.mkdirSync(state);
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    let exited = false;
    bystander.on("exit", () => { exited = true; });
    fs.writeFileSync(path.join(state, "daemon.pid"), JSON.stringify({ pid: bystander.pid }));
    fs.writeFileSync(path.join(state, "daemon.sock"), "");
    const env = { ...process.env, HOME: home, GEMINI_WEB_PROFILE: path.join(home, "p"), GEMINI_WEB_STATE: state };
    const r = spawnSync(process.execPath, [BIN, "daemon", "stop"], { encoding: "utf8", env, timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not running/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(exited, false, "the unrelated process must not be signalled");
    assert.equal(fs.existsSync(path.join(state, "daemon.pid")), false);
    assert.equal(fs.existsSync(path.join(state, "daemon.sock")), false);
  } finally {
    bystander.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("daemon.log is created private (0600)", async () => {
  const d = await fakeDaemon(() => {});
  try {
    // With a daemon already listening, 'daemon run' logs one line and exits: no browser.
    const r = await d.cli(["daemon", "run"]);
    assert.equal(r.status, 0, r.stderr);
    const logFile = path.join(d.state, "daemon.log");
    assert.match(fs.readFileSync(logFile, "utf8"), /already listening/);
    assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  } finally { await d.close(); }
});

// A stand-in for the Playwright page and prompt box. `stuck` text survives select-all + Backspace.
function fakeComposer(initial, { stuck = false } = {}) {
  let text = initial;
  let selected = false;
  const keys = [];
  const composer = { click: async () => {}, innerText: async () => text + "\n" };
  const page = {
    waitForTimeout: async () => {},
    keyboard: {
      press: async (key) => {
        keys.push(key);
        if (key === "ControlOrMeta+A") selected = true;
        if (key === "Backspace" && selected && !stuck) text = "";
      },
    },
  };
  return { page, composer, keys };
}

test("clearComposer empties leftover text and verifies the box is empty", async () => {
  const f = fakeComposer("left over from an earlier prompt");
  await clearComposer(f.page, f.composer);
  assert.deepEqual(f.keys, ["ControlOrMeta+A", "Backspace"]);
  assert.equal((await f.composer.innerText()).trim(), "");
  const empty = fakeComposer("");
  await clearComposer(empty.page, empty.composer);
});

test("clearComposer refuses to continue when the box cannot be emptied", async () => {
  const f = fakeComposer("sticky text", { stuck: true });
  await assert.rejects(clearComposer(f.page, f.composer), /Could not clear the Gemini prompt box/);
});
