// grok-web command dispatch. The browser stack (Playwright) is imported lazily so
// --help, status and daemon status/stop work without launching or loading a browser.
import fs from "node:fs";
import readline from "node:readline";
import { parseArgs, resolvePrompt, shouldReadStdin, UsageError, HELP } from "./args.js";
import { HOME_DIR, PROFILE_DIR, USAGE_FILE, SOCK_PATH, profileExists, tightenIfExists } from "./paths.js";
import { readAuthState, recordOk, recordReloginRequired, authStatePath, RELOGIN_REQUIRED } from "./authstate.js";
import { readUsageLog, summariseUsage } from "./usage.js";
import { EXIT, ERR, ReloginRequiredError, TimeoutError, renderResult, toErrorInfo, reloginMessage } from "./output.js";
import { recordOutcome } from "./record.js";
import { runDaemon, startDaemon, stopDaemon, daemonStatus, daemonPrompt } from "./daemon.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function readStdin(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function tilde(p) {
  const home = process.env.HOME || "";
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { resolve("no-tty"); return; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(promptText, () => { rl.close(); resolve("enter"); });
    rl.on("SIGINT", () => { rl.close(); resolve("interrupt"); });
  });
}

function emit(io, rendered) {
  if (rendered.stderr) io.stderr.write(rendered.stderr);
  if (rendered.stdout) io.stdout.write(rendered.stdout);
  return rendered.exitCode;
}

async function cmdLogin(io) {
  const stopped = await stopDaemon();
  if (stopped.wasRunning) io.stderr.write("Stopped the grok-web daemon so the browser profile is free for login.\n");
  const { launchProfile, firstPage, closeContext } = await import("./browser.js");
  const { pageVerdict } = await import("./grok.js");
  const { GROK_URL } = await import("./selectors.js");
  const { context, browserName } = await launchProfile({ headed: true });
  let closed = false;
  context.on("close", () => { closed = true; });
  // Keep the most recent verdict so we still know the state if the window is simply closed.
  let verdict = { status: "unknown", reason: null };
  let busy = false;
  let page = null;
  const check = async () => {
    if (closed || busy || !page) return;
    busy = true;
    try { const v = await pageVerdict(page); if (!closed) verdict = v; } catch { /* navigating or closing */ }
    busy = false;
  };
  const poll = setInterval(check, 1500);
  try {
    page = await firstPage(context);
    await page.goto(GROK_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    io.stderr.write("Opened " + GROK_URL + " in " + browserName + " using profile " + tilde(PROFILE_DIR) + "\n");
    io.stderr.write("Sign in to Grok in that window and complete any Cloudflare check.\n");
    const enter = waitForEnter("When grok.com is open and signed in, press Enter here (or just close the browser window)... ");
    const closedP = new Promise((resolve) => { const t = setInterval(() => { if (closed) { clearInterval(t); resolve("closed"); } }, 500); });
    const how = await Promise.race([enter, closedP]);
    if (how === "no-tty") { io.stderr.write("(no terminal attached; waiting for the browser window to be closed)\n"); await closedP; }
    if (!closed) {
      // Final look at the live page; allow a few seconds for it to settle.
      const deadline = Date.now() + 8000;
      do {
        while (busy) await new Promise((r) => setTimeout(r, 100));
        verdict = { status: "unknown", reason: null };
        await check();
        if (verdict.status !== "unknown" || closed) break;
        await new Promise((r) => setTimeout(r, 500));
      } while (Date.now() < deadline);
    }
  } finally {
    clearInterval(poll);
    if (!closed) await closeContext(context);
  }
  if (verdict.status === "ok") {
    recordOk(HOME_DIR);
    io.stderr.write("Signed in. Session saved in " + tilde(PROFILE_DIR) + "; auth state: ok\n");
    return EXIT.OK;
  }
  if (verdict.status === RELOGIN_REQUIRED) {
    recordReloginRequired(HOME_DIR, verdict.reason);
    io.stderr.write("grok-web: " + reloginMessage(verdict.reason).replace("Run 'grok-web login'.", "Run 'grok-web login' again and finish signing in.") + "\n");
    return EXIT.RELOGIN;
  }
  io.stderr.write("Browser closed before the sign-in state could be read; auth-state.json left unchanged. Send a prompt (or run 'grok-web login' and press Enter instead of closing the window) to confirm the session.\n");
  return EXIT.OK;
}

function fmtDur(ms) {
  if (!Number.isFinite(ms)) return "?";
  const sec = Math.round(ms / 1000);
  if (sec < 90) return sec + "s";
  const min = Math.round(sec / 60);
  if (min < 90) return min + "m";
  return (min / 60).toFixed(1) + "h";
}

function daemonLine(d) {
  if (!d.running) return "Daemon: not running" + (d.starting ? " (starting)" : "");
  return "Daemon: running (PID " + d.pid + ", up " + fmtDur(d.uptimeMs) + ", idle " + fmtDur(d.idleMs) + ", stops after " + fmtDur(d.idleTimeoutMs) + " idle, " + (d.served ?? 0) + " prompts served" + (d.browserAlive === false ? ", browser not ready" : "") + ")";
}

export function authLine(auth) {
  if (!auth) return "Auth: unknown (no auth-state.json yet - run 'grok-web login')";
  if (auth.status === RELOGIN_REQUIRED) {
    return "Auth: RELOGIN REQUIRED (" + (auth.reason || "unknown") + ") since " + (auth.since || "?") + (auth.notified ? ", alert sent" : ", alert not yet sent") + " - run 'grok-web login'";
  }
  if (auth.status === "ok") return "Auth: ok (last successful reply " + (auth.lastOk || "?") + ")";
  return "Auth: " + auth.status;
}

async function cmdStatus(io, json) {
  tightenIfExists(HOME_DIR);
  tightenIfExists(PROFILE_DIR);
  const d = await daemonStatus();
  const usage = summariseUsage(readUsageLog(USAGE_FILE));
  const exists = profileExists();
  const auth = readAuthState(HOME_DIR);
  if (json) {
    io.stdout.write(JSON.stringify({ home: HOME_DIR, profileDir: PROFILE_DIR, profileExists: exists, auth, authStateFile: authStatePath(HOME_DIR), daemon: d, usageFile: USAGE_FILE, usage }, null, 2) + "\n");
    return EXIT.OK;
  }
  io.stdout.write([
    authLine(auth),
    daemonLine(d),
    "Profile: " + tilde(PROFILE_DIR) + (exists ? " (present)" : " (missing - run 'grok-web login')"),
    "Usage log: " + tilde(USAGE_FILE) + " (" + usage.entries + " entries: " + usage.ok + " ok, " + usage.failed + " failed, " + usage.okToday + " ok today)",
  ].join("\n") + "\n");
  return EXIT.OK;
}

// One-shot: fresh browser for a single prompt. Returns the result object.
async function promptOneShot(opts, prompt) {
  const startedMs = Date.now();
  const { launchProfile, firstPage, closeContext } = await import("./browser.js");
  const { runPromptOnPage } = await import("./run.js");
  let outcome = { startedMs, prompt, requestedModel: opts.model };
  let context = null;
  // Hard ceiling so a stuck browser step can never hang silently: reply timeout plus 90s of setup.
  const ceilingMs = opts.timeoutSec * 1000 + 90000;
  let watchdog = null;
  const stuck = new Promise((_, reject) => {
    watchdog = setTimeout(() => reject(Object.assign(new Error("gave up after " + Math.round(ceilingMs / 1000) + "s (browser step stuck). Retry, or use --headed to see the page."), { stuck: true })), ceilingMs);
    watchdog.unref();
  });
  try {
    const work = (async () => {
      context = (await launchProfile({ headed: opts.headed })).context;
      const page = await firstPage(context);
      return runPromptOnPage(page, prompt, { model: opts.model, timeoutSec: opts.timeoutSec, warm: false });
    })();
    work.catch(() => {}); // if the watchdog wins, a later rejection must not be unhandled
    const r = await Promise.race([work, stuck]);
    outcome = { ...outcome, response: r.response, model: r.model.active, note: r.model.note };
  } catch (e) {
    outcome.error = e.stuck ? new TimeoutError(e.message, "browser_stuck") : e;
  } finally {
    clearTimeout(watchdog);
    if (context) await closeContext(context, 5000);
  }
  return recordOutcome(HOME_DIR, outcome);
}

async function cmdPrompt(io, opts, prompt) {
  if (!profileExists()) {
    // Never signed in on this machine: same alert path as an expired session.
    return emit(io, renderResult(recordOutcome(HOME_DIR, { startedMs: Date.now(), prompt, requestedModel: opts.model, error: new ReloginRequiredError("no_profile") }), opts));
  }
  let result;
  if (opts.daemon && !opts.headed) {
    result = await daemonPrompt({ prompt, model: opts.model, timeoutSec: opts.timeoutSec });
  } else {
    // One-shot (--no-daemon or --headed): free the profile if the daemon holds it.
    const stopped = await stopDaemon();
    if (stopped.wasRunning) io.stderr.write("grok-web: stopped the warm daemon so this one-shot run can use the browser profile.\n");
    result = await promptOneShot(opts, prompt);
  }
  for (const w of result.warnings || []) io.stderr.write("grok-web: " + w + "\n");
  return emit(io, renderResult(result, opts));
}

async function cmdDaemon(io, opts) {
  const action = opts.daemonAction;
  if (action === "run") return runDaemon();
  if (action === "start") {
    if (!profileExists()) throw new ReloginRequiredError("no_profile");
    const r = await startDaemon();
    let st = r.status;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && st.running && st.browserAlive === false) { await new Promise((res) => setTimeout(res, 300)); st = await daemonStatus(); }
    io.stdout.write((r.started ? "Started" : "Already running") + ": " + daemonLine(st).replace("Daemon: ", "") + "\n");
    return EXIT.OK;
  }
  if (action === "stop") {
    const r = await stopDaemon();
    io.stdout.write((r.wasRunning ? "Daemon stopped." + (r.forced ? " (forced)" : "") : "Daemon is not running." + (r.staleCleaned ? " Removed stale socket/PID files." : "")) + "\n");
    return EXIT.OK;
  }
  const st = await daemonStatus();
  if (opts.json) io.stdout.write(JSON.stringify(st, null, 2) + "\n");
  else io.stdout.write(daemonLine(st) + "\nSocket: " + tilde(SOCK_PATH) + "\n");
  return EXIT.OK;
}

export async function main(argv, io = process) {
  const wantsJson = argv.includes("--json");
  const fail = (error, json) => emit(io, renderResult({ ok: false, error }, { json }));
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) {
    if (!(e instanceof UsageError)) throw e;
    if (wantsJson) return fail({ code: ERR.USAGE, reason: e.message, message: e.message }, true);
    io.stderr.write("grok-web: " + e.message + "\n\n" + HELP);
    return EXIT.USAGE;
  }
  if (opts.help) { io.stdout.write(HELP); return EXIT.OK; }
  if (opts.version) { io.stdout.write(VERSION + "\n"); return EXIT.OK; }
  try {
    if (opts.command === "login") return await cmdLogin(io);
    if (opts.command === "status") return await cmdStatus(io, opts.json);
    if (opts.command === "daemon") return await cmdDaemon(io, opts);
    const stdinText = shouldReadStdin(opts, !!io.stdin.isTTY) ? await readStdin(io.stdin) : "";
    const prompt = resolvePrompt(opts, stdinText);
    if (!prompt) {
      if (opts.json) return fail({ code: ERR.USAGE, reason: "no prompt given", message: "no prompt given" }, true);
      io.stderr.write("grok-web: no prompt given\n\n" + HELP);
      return EXIT.USAGE;
    }
    return await cmdPrompt(io, opts, prompt);
  } catch (e) {
    return fail(toErrorInfo(e), opts.json);
  }
}
