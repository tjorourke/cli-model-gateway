// Warm background daemon: keeps one headless Chrome with the gemini-web profile and one
// Gemini tab open, and serves prompts from CLI calls over a Unix domain socket.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchProfile, firstPage, closeContext, STATE_DIR, USAGE_FILE, GEMINI_URL } from "./browser.js";
import { appendUsage } from "./usage.js";
import { runPromptOnPage } from "./run.js";
import { NotSignedInError } from "./gemini.js";

export const SOCK_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");
const DEFAULT_IDLE_MS = 30 * 60 * 1000;

export function idleMs() {
  const v = Number(process.env.GEMINI_WEB_DAEMON_IDLE_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_IDLE_MS;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// A PID from the pid file may have been reused by an unrelated process. Only a process
// whose command line is the daemon's may be signalled.
export function isDaemonPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    return command.includes("gemini-web.js daemon run");
  } catch { return false; }
}

// Serial queue for the daemon's single browser tab. A pushed task whose client has gone
// by the time it reaches the front is skipped, so an abandoned prompt is never sent.
export function createPromptQueue({ onSkip = () => {}, onError = () => {} } = {}) {
  let chain = Promise.resolve();
  let depth = 0;
  return {
    get depth() { return depth; },
    // Runs after everything queued so far, without counting as a queued prompt.
    run(task) { chain = chain.then(task).catch(onError); return chain; },
    push(task, isGone = () => false) {
      depth++;
      chain = chain.then(async () => {
        try {
          if (isGone()) onSkip();
          else await task();
        } finally { depth--; }
      }).catch(onError);
      return chain;
    },
  };
}

export function readPidFile() {
  try {
    const j = JSON.parse(fs.readFileSync(PID_PATH, "utf8"));
    return j && Number.isInteger(j.pid) ? j : null;
  } catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unlink = (p) => { try { fs.unlinkSync(p); } catch { /* absent */ } };

function request(msg, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCK_PATH);
    let buf = "";
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { sock.destroy(); finish(reject, Object.assign(new Error("daemon request timed out"), { code: "DAEMON_TIMEOUT" })); }, timeoutMs);
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        sock.end();
        try { finish(resolve, JSON.parse(buf.slice(0, nl))); } catch (e) { finish(reject, e); }
      }
    });
    sock.on("error", (e) => finish(reject, e));
    sock.on("close", () => finish(reject, Object.assign(new Error("daemon closed the connection"), { code: "DAEMON_CLOSED" })));
  });
}

async function socketAlive() {
  if (!fs.existsSync(SOCK_PATH)) return false;
  try { const r = await request({ type: "ping" }, 3000); return !!(r && r.ok); } catch { return false; }
}

// Remove socket/PID files only when no live daemon owns them.
export async function cleanStaleDaemonFiles() {
  const info = readPidFile();
  if (info && pidAlive(info.pid)) return false;
  if (!info && !fs.existsSync(SOCK_PATH)) return false;
  if (await socketAlive()) return false;
  unlink(SOCK_PATH);
  unlink(PID_PATH);
  return true;
}

export async function daemonStatus() {
  if (!(await socketAlive())) {
    const info = readPidFile();
    return { running: false, starting: !!(info && pidAlive(info.pid)), stale: !!(info || fs.existsSync(SOCK_PATH)) };
  }
  try {
    const s = await request({ type: "status" }, 5000);
    return { running: true, ...s };
  } catch {
    const info = readPidFile();
    return { running: true, pid: info && info.pid };
  }
}

export async function startDaemon({ waitMs = 60000 } = {}) {
  if (await socketAlive()) return { started: false, status: await daemonStatus() };
  const info = readPidFile();
  if (!(info && pidAlive(info.pid))) {
    await cleanStaleDaemonFiles();
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const bin = fileURLToPath(new URL("../bin/gemini-web.js", import.meta.url));
    const log = fs.openSync(LOG_PATH, "a", 0o600);
    const child = spawn(process.execPath, [bin, "daemon", "run"], { detached: true, stdio: ["ignore", log, log], env: process.env });
    child.unref();
    fs.closeSync(log);
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await socketAlive()) return { started: true, status: await daemonStatus() };
    await sleep(200);
  }
  throw new Error("The gemini-web daemon did not start in time. See " + LOG_PATH);
}

export async function stopDaemon({ waitMs = 20000 } = {}) {
  const info = readPidFile();
  const listening = await socketAlive();
  if (!listening) {
    if (info && pidAlive(info.pid) && isDaemonPid(info.pid)) {
      try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
    } else if (info && pidAlive(info.pid)) {
      // The PID now belongs to some other process: leave it alone, the files are stale.
      unlink(SOCK_PATH);
      unlink(PID_PATH);
      return { stopped: false, wasRunning: false, staleCleaned: true };
    } else {
      const stale = !!(info || fs.existsSync(SOCK_PATH));
      await cleanStaleDaemonFiles();
      return { stopped: false, wasRunning: false, staleCleaned: stale };
    }
  } else {
    await request({ type: "stop" }, 5000).catch(() => {});
  }
  const pid = info && info.pid;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(SOCK_PATH) && !fs.existsSync(PID_PATH) && !(pid && pidAlive(pid) && isDaemonPid(pid))) return { stopped: true, wasRunning: true };
    await sleep(200);
  }
  if (pid && pidAlive(pid) && isDaemonPid(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  await sleep(300);
  unlink(SOCK_PATH);
  unlink(PID_PATH);
  return { stopped: true, wasRunning: true, forced: true };
}

// Client side: send a prompt through the daemon, starting it if needed.
export async function daemonPrompt(payload) {
  await startDaemon();
  const timeoutMs = payload.timeoutSec * 1000 + 180000; // reply timeout + setup + queue slack
  try {
    return await request({ type: "prompt", ...payload }, timeoutMs);
  } catch (e) {
    // Resend only when the connection was never established, so the daemon cannot have
    // received the prompt. After any other failure (the daemon died or closed the
    // connection mid-prompt, a timeout) the prompt may already have been submitted.
    if (e.code !== "ENOENT" && e.code !== "ECONNREFUSED") throw e;
    await startDaemon();
    return request({ type: "prompt", ...payload }, timeoutMs);
  }
}

// ---------------- daemon process ----------------

export async function runDaemon() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const log = (...a) => { try { fs.appendFileSync(LOG_PATH, new Date().toISOString() + " " + a.join(" ") + "\n", { mode: 0o600 }); } catch { /* ignore */ } };

  if (await socketAlive()) { log("another daemon is already listening; exiting"); return 0; }
  const info = readPidFile();
  if (info && info.pid !== process.pid && pidAlive(info.pid)) { log("another daemon pid " + info.pid + " is alive; exiting"); return 0; }
  await cleanStaleDaemonFiles();

  const startedAt = Date.now();
  let lastActivity = Date.now();
  let context = null;
  let page = null;
  let homeUrl = null;
  let browserClosed = false;
  let served = 0;
  const queue = createPromptQueue({
    onSkip: () => log("skipped a queued prompt whose client had disconnected"),
    onError: (e) => log("queue error: " + e.message),
  });
  let stopping = false;

  async function launch() {
    const launched = await launchProfile({ headed: false });
    context = launched.context;
    browserClosed = false;
    context.on("close", () => { browserClosed = true; });
    page = await firstPage(context);
    await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    homeUrl = page.url().replace(/\/sessions\/.*$/, "/");
    log("browser launched (" + launched.browserName + ") at " + homeUrl);
  }

  const healthy = () => !!(context && !browserClosed && page && !page.isClosed());

  async function dropBrowser() {
    if (context) await closeContext(context, 5000);
    context = null; page = null;
  }

  async function ensureBrowser() {
    if (healthy()) return;
    log("browser/page gone; relaunching");
    await dropBrowser();
    await launch();
  }

  async function handlePrompt(msg) {
    const started = Date.now();
    const timestamp = new Date(started).toISOString();
    const files = Array.isArray(msg.files) ? msg.files : [];
    let mode = { active: null, note: null };
    let ok = false;
    let response = "";
    let error = null;
    let sessionUrl = null;
    let sessionName = msg.session || null;
    let how = null;
    // submitted turns true once the prompt is being sent to Gemini.
    const state = { submitted: false };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await ensureBrowser();
          const r = await runPromptOnPage(page, msg.prompt, { model: msg.model, files, timeoutSec: msg.timeoutSec, warm: true, homeUrl, continueSession: !!msg.continueSession, session: msg.session || null, state });
          response = r.response;
          mode = r.mode;
          sessionUrl = r.sessionUrl;
          sessionName = r.session;
          how = r.how;
          ok = true;
          break;
        } catch (e) {
          const browserProblem = !healthy() || /closed|crashed|Target page|disconnected/i.test(e.message || "");
          // Never run a prompt a second time once it has been submitted.
          if (attempt === 1 || !browserProblem || e instanceof NotSignedInError || state.submitted) throw e;
          log("browser problem during prompt, relaunching once: " + String(e.message).split("\n")[0]);
          await dropBrowser();
        }
      }
    } catch (e) {
      error = { message: e.message, code: typeof e.code === "number" ? e.code : 1, notSignedIn: e instanceof NotSignedInError };
    }
    served++;
    const durationMs = Date.now() - started;
    try {
      appendUsage(USAGE_FILE, {
        timestamp,
        mode: msg.model || "default",
        activeMode: mode.active || null,
        promptChars: msg.prompt.length,
        responseChars: response.length,
        durationMs,
        ok,
        ...(files.length ? { files: files.length } : {}),
        sessionUrl,
        ...(sessionName ? { session: sessionName } : {}),
      });
    } catch (e) { log("could not write usage log: " + e.message); }
    return { ok, response, model: mode.active || msg.model || "default", activeMode: mode.active || null, note: mode.note || null, durationMs, timestamp, error, sessionUrl, session: sessionName, how };
  }

  const server = net.createServer((sock) => {
    let buf = "";
    let gone = false; // the client hung up (for example the bridge stopped it on a timeout)
    sock.on("error", () => {});
    sock.on("close", () => { gone = true; });
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch { sock.end(JSON.stringify({ ok: false, error: { message: "bad request", code: 1 } }) + "\n"); return; }
      lastActivity = Date.now();
      const reply = (obj) => { try { sock.end(JSON.stringify(obj) + "\n"); } catch { /* client gone */ } };
      if (msg.type === "ping") return reply({ ok: true, pid: process.pid });
      if (msg.type === "status") {
        return reply({
          ok: true, pid: process.pid, startedAt: new Date(startedAt).toISOString(), uptimeMs: Date.now() - startedAt,
          idleMs: Date.now() - lastActivity, idleTimeoutMs: idleMs(), served, queued: queue.depth, browserAlive: healthy(), homeUrl,
        });
      }
      if (msg.type === "stop") { reply({ ok: true }); setTimeout(() => shutdown("stop request"), 50); return; }
      if (msg.type === "prompt") {
        queue.push(async () => {
          try { reply(await handlePrompt(msg)); }
          finally { lastActivity = Date.now(); }
        }, () => gone);
        return;
      }
      reply({ ok: false, error: { message: "unknown request", code: 1 } });
    });
  });

  async function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    log("shutting down: " + reason);
    server.close();
    if (context) await closeContext(context, 8000);
    unlink(SOCK_PATH);
    try { const p = readPidFile(); if (!p || p.pid === process.pid) unlink(PID_PATH); } catch { /* ignore */ }
    process.exit(0);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(SOCK_PATH, () => resolve());
    });
  } catch (e) {
    log("could not listen: " + e.message);
    return 1;
  }
  fs.chmodSync(SOCK_PATH, 0o600);
  fs.writeFileSync(PID_PATH, JSON.stringify({ pid: process.pid, startedAt: new Date(startedAt).toISOString() }) + "\n", { mode: 0o600 });
  log("daemon listening on " + SOCK_PATH + " pid " + process.pid);

  // Warm the browser straight away.
  queue.run(() => launch().catch((e) => { log("initial launch failed: " + String(e.message).split("\n")[0]); context = null; page = null; }));

  setInterval(() => {
    if (queue.depth === 0 && Date.now() - lastActivity >= idleMs()) shutdown("idle for " + Math.round(idleMs() / 1000) + "s");
  }, Math.min(30000, Math.max(1000, Math.floor(idleMs() / 4))));

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  return new Promise(() => {});
}
