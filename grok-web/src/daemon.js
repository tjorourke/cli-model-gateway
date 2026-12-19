// Warm background daemon: keeps one headless browser with the grok-web profile and one
// grok.com tab open, and serves prompts from CLI calls over a Unix domain socket (0600).
// It exits by itself after being idle (default 30 minutes, GROK_WEB_DAEMON_IDLE_MS).
import fs from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HOME_DIR, SOCK_PATH, PID_PATH, LOG_PATH, ensurePrivateDir } from "./paths.js";
import { CliError, toErrorInfo } from "./output.js";
import { recordOutcome } from "./record.js";

export { SOCK_PATH, PID_PATH, LOG_PATH };
const DEFAULT_IDLE_MS = 30 * 60 * 1000;

export function idleMs(env = process.env) {
  const v = Number(env.GROK_WEB_DAEMON_IDLE_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_IDLE_MS;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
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
    ensurePrivateDir(HOME_DIR);
    const bin = fileURLToPath(new URL("../bin/grok-web.js", import.meta.url));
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
  throw new Error("The grok-web daemon did not start in time. See " + LOG_PATH);
}

export async function stopDaemon({ waitMs = 20000 } = {}) {
  const info = readPidFile();
  const listening = await socketAlive();
  if (!listening) {
    if (info && pidAlive(info.pid)) {
      try { process.kill(info.pid, "SIGTERM"); } catch { /* gone */ }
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
    if (!fs.existsSync(SOCK_PATH) && !fs.existsSync(PID_PATH) && !(pid && pidAlive(pid))) return { stopped: true, wasRunning: true };
    await sleep(200);
  }
  if (pid && pidAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  await sleep(300);
  unlink(SOCK_PATH);
  unlink(PID_PATH);
  return { stopped: true, wasRunning: true, forced: true };
}

// Client side: send a prompt through the daemon, starting it if needed.
// payload: { prompt, model, timeoutSec }. Resolves to the result object from recordOutcome.
export async function daemonPrompt(payload) {
  await startDaemon();
  const timeoutMs = payload.timeoutSec * 1000 + 180000; // reply timeout + setup + queue slack
  try {
    return await request({ type: "prompt", ...payload }, timeoutMs);
  } catch (e) {
    if (e.code === "DAEMON_TIMEOUT") throw e;
    await startDaemon();
    return request({ type: "prompt", ...payload }, timeoutMs);
  }
}

// ---------------- daemon process ----------------

export async function runDaemon() {
  // The browser stack is loaded only here so status/stop never need Playwright.
  const { launchProfile, firstPage, closeContext } = await import("./browser.js");
  const { runPromptOnPage } = await import("./run.js");
  const { GROK_URL } = await import("./selectors.js");

  ensurePrivateDir(HOME_DIR);
  const log = (...a) => { try { fs.appendFileSync(LOG_PATH, new Date().toISOString() + " " + a.join(" ") + "\n", { mode: 0o600 }); } catch { /* ignore */ } };

  if (await socketAlive()) { log("another daemon is already listening; exiting"); return 0; }
  const info = readPidFile();
  if (info && info.pid !== process.pid && pidAlive(info.pid)) { log("another daemon pid " + info.pid + " is alive; exiting"); return 0; }
  await cleanStaleDaemonFiles();

  const startedAt = Date.now();
  let lastActivity = Date.now();
  let context = null;
  let page = null;
  let browserClosed = false;
  let served = 0;
  let queueDepth = 0;
  let chain = Promise.resolve();
  let stopping = false;

  async function launch() {
    const launched = await launchProfile({ headed: false });
    context = launched.context;
    browserClosed = false;
    context.on("close", () => { browserClosed = true; });
    page = await firstPage(context);
    await page.goto(GROK_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    log("browser launched (" + launched.browserName + ")");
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
    const startedMs = Date.now();
    const prompt = String(msg.prompt || "");
    let outcome = { startedMs, prompt, requestedModel: msg.model || null };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await ensureBrowser();
          const r = await runPromptOnPage(page, prompt, { model: msg.model, timeoutSec: msg.timeoutSec, warm: true });
          outcome = { ...outcome, response: r.response, model: r.model.active, note: r.model.note };
          break;
        } catch (e) {
          const browserProblem = !healthy() || /closed|crashed|Target page|disconnected/i.test(e.message || "");
          if (attempt === 1 || !browserProblem || e instanceof CliError) throw e;
          log("browser problem during prompt, relaunching once: " + String(e.message).split("\n")[0]);
          await dropBrowser();
        }
      }
    } catch (e) {
      outcome.error = e;
      const info = toErrorInfo(e);
      log("prompt failed: " + info.code + " (" + info.reason + ")");
    }
    served++;
    const result = recordOutcome(HOME_DIR, outcome);
    for (const w of result.warnings) log(w);
    return result;
  }

  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch { sock.end(JSON.stringify({ ok: false, error: { code: "error", reason: "bad request", message: "bad request" } }) + "\n"); return; }
      lastActivity = Date.now();
      const reply = (obj) => { try { sock.end(JSON.stringify(obj) + "\n"); } catch { /* client gone */ } };
      if (msg.type === "ping") return reply({ ok: true, pid: process.pid });
      if (msg.type === "status") {
        return reply({
          ok: true, pid: process.pid, startedAt: new Date(startedAt).toISOString(), uptimeMs: Date.now() - startedAt,
          idleMs: Date.now() - lastActivity, idleTimeoutMs: idleMs(), served, queued: queueDepth, browserAlive: healthy(),
        });
      }
      if (msg.type === "stop") { reply({ ok: true }); setTimeout(() => shutdown("stop request"), 50); return; }
      if (msg.type === "prompt") {
        queueDepth++;
        chain = chain.then(async () => {
          try { reply(await handlePrompt(msg)); }
          finally { queueDepth--; lastActivity = Date.now(); }
        }).catch((e) => { log("queue error: " + e.message); });
        return;
      }
      reply({ ok: false, error: { code: "error", reason: "unknown request", message: "unknown request" } });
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

  // Create the socket already private (umask), then chmod as a belt-and-braces step.
  const oldUmask = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(SOCK_PATH, () => resolve());
    });
  } catch (e) {
    log("could not listen: " + e.message);
    return 1;
  } finally {
    process.umask(oldUmask);
  }
  fs.chmodSync(SOCK_PATH, 0o600);
  fs.writeFileSync(PID_PATH, JSON.stringify({ pid: process.pid, startedAt: new Date(startedAt).toISOString() }) + "\n", { mode: 0o600 });
  log("daemon listening on " + SOCK_PATH + " pid " + process.pid);

  // Warm the browser straight away.
  chain = chain.then(() => launch()).catch((e) => { log("initial launch failed: " + String(e.message).split("\n")[0]); context = null; page = null; });

  setInterval(() => {
    if (queueDepth === 0 && Date.now() - lastActivity >= idleMs()) shutdown("idle for " + Math.round(idleMs() / 1000) + "s");
  }, Math.min(30000, Math.max(1000, Math.floor(idleMs() / 4))));

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  return new Promise(() => {});
}
