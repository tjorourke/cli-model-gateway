// gemini-web command dispatch.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseArgs, resolvePrompt, UsageError, HELP } from "./args.js";
import { summariseUsage, readUsageLog, appendUsage } from "./usage.js";
import { launchProfile, firstPage, closeContext, profileExists, PROFILE_DIR, USAGE_FILE, GEMINI_URL, NOT_SIGNED_IN } from "./browser.js";
import { signInState, NotSignedInError } from "./gemini.js";
import { runPromptOnPage } from "./run.js";
import { readSessions, removeSession, SESSIONS_FILE } from "./sessions.js";
import { runDaemon, startDaemon, stopDaemon, daemonStatus, daemonPrompt, SOCK_PATH } from "./daemon.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function readStdin(stream) {
  if (stream.isTTY) return "";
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

async function cmdLogin() {
  const stopped = await stopDaemon();
  if (stopped.wasRunning) process.stderr.write("Stopped the gemini-web daemon so the browser profile is free for login.\n");
  const { context, browserName } = await launchProfile({ headed: true });
  let closed = false;
  context.on("close", () => { closed = true; });
  try {
    const page = await firstPage(context);
    await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    process.stderr.write("Opened " + GEMINI_URL + " in " + browserName + " using profile " + tilde(PROFILE_DIR) + "\n");
    process.stderr.write("Sign in to your Google account in that window.\n");
    const enter = waitForEnter("When Gemini is open and signed in, press Enter here (or just close the browser window)... ");
    const closedP = new Promise((resolve) => { const t = setInterval(() => { if (closed) { clearInterval(t); resolve("closed"); } }, 500); });
    const how = await Promise.race([enter, closedP]);
    if (how === "no-tty") { process.stderr.write("(no terminal attached; waiting for the browser window to be closed)\n"); await closedP; }
    let state = "unknown";
    if (!closed) {
      try { state = await signInState(page, 8000); } catch { state = "unknown"; }
    }
    if (!closed) await closeContext(context);
    if (state === "signed-in") {
      process.stderr.write("Signed in. Session saved in " + tilde(PROFILE_DIR) + "\n");
      return 0;
    }
    if (state === "signed-out") {
      process.stderr.write(NOT_SIGNED_IN.replace(" first.", " again and finish signing in.") + "\n");
      return 3;
    }
    process.stderr.write("Browser closed. Profile saved in " + tilde(PROFILE_DIR) + ". Run 'gemini-web status' and then try a prompt to confirm the session.\n");
    return 0;
  } finally {
    if (!closed) await closeContext(context);
  }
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

async function cmdStatus(json) {
  const d = await daemonStatus();
  const entries = readUsageLog(USAGE_FILE);
  const s = summariseUsage(entries);
  const exists = profileExists();
  if (json) {
    process.stdout.write(JSON.stringify({ profileDir: PROFILE_DIR, profileExists: exists, usageFile: USAGE_FILE, usageEntries: entries.length, daemon: d, ...s }, null, 2) + "\n");
    return 0;
  }
  const lines = [
    daemonLine(d),
    "Profile: " + tilde(PROFILE_DIR) + (exists ? " (present)" : " (missing - run 'gemini-web login')"),
    "Usage log: " + tilde(USAGE_FILE) + " (" + entries.length + " entries)",
    "Pro prompts in the last 4 hours: " + s.proLast4h + " / " + s.proLimit + " (Workspace Business Standard limit)",
    "Thinking prompts today: " + s.thinkingToday + " / " + s.thinkingLimit + " (Workspace Business Standard limit)",
    "All successful prompts today: " + s.totalToday,
  ];
  if (s.nextProSlotAt) lines.push("Next Pro slot frees at: " + new Date(s.nextProSlotAt).toLocaleString());
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

async function cmdPrompt(opts, prompt) {
  const files = opts.files.map((f) => path.resolve(f));
  for (const f of files) {
    if (!fs.existsSync(f)) throw Object.assign(new Error("File not found: " + f), { code: 2 });
  }
  if (!profileExists()) throw new NotSignedInError();
  const started = Date.now();
  const timestamp = new Date(started).toISOString();
  let mode = { active: null, note: null };
  let ok = false;
  let response = "";
  let oneShotSession = { sessionUrl: null, session: null };
  const { context } = await launchProfile({ headed: opts.headed });
  // Hard ceiling so a stuck browser step can never hang silently: reply timeout plus 90s of setup.
  const ceilingMs = opts.timeoutSec * 1000 + 90000;
  const watchdog = setTimeout(async () => {
    process.stderr.write("gemini-web: gave up after " + Math.round(ceilingMs / 1000) + "s (browser step stuck). Retry, or use --headed to see the page.\n");
    try { appendUsage(USAGE_FILE, { timestamp, mode: opts.model || "default", activeMode: mode.active || null, promptChars: prompt.length, responseChars: 0, durationMs: Date.now() - started, ok: false }); } catch { /* ignore */ }
    await closeContext(context, 5000);
    process.exit(4);
  }, ceilingMs);
  watchdog.unref();
  try {
    const page = await firstPage(context);
    const r = await runPromptOnPage(page, prompt, { model: opts.model, files, timeoutSec: opts.timeoutSec, warm: false, continueSession: !!opts.continueSession, session: opts.session || null });
    mode = r.mode;
    oneShotSession = { sessionUrl: r.sessionUrl, session: r.session };
    if (mode.note) process.stderr.write("gemini-web: " + mode.note + "\n");
    response = r.response;
    ok = true;
  } finally {
    await closeContext(context);
    clearTimeout(watchdog);
    const durationMs = Date.now() - started;
    try {
      appendUsage(USAGE_FILE, {
        timestamp,
        mode: opts.model || "default",
        activeMode: mode.active || null,
        promptChars: prompt.length,
        responseChars: response.length,
        durationMs,
        ok,
        ...(files.length ? { files: files.length } : {}),
        sessionUrl: oneShotSession.sessionUrl,
        ...(oneShotSession.session ? { session: oneShotSession.session } : {}),
      });
    } catch (e) { process.stderr.write("gemini-web: could not write usage log: " + e.message + "\n"); }
    if (ok) {
      if (opts.json) {
        process.stdout.write(JSON.stringify({ prompt, model: mode.active || opts.model || "default", activeMode: mode.active || null, response, durationMs, timestamp, sessionUrl: oneShotSession.sessionUrl, ...(oneShotSession.session ? { session: oneShotSession.session } : {}) }, null, 2) + "\n");
      } else {
        process.stdout.write(response + "\n");
      }
    }
  }
  return 0;
}

async function cmdPromptViaDaemon(opts, prompt, files) {
  if (!profileExists()) throw new NotSignedInError();
  const res = await daemonPrompt({ prompt, model: opts.model, files, timeoutSec: opts.timeoutSec, continueSession: !!opts.continueSession, session: opts.session || null });
  if (res.note) process.stderr.write("gemini-web: " + res.note + "\n");
  if (!res.ok) {
    const e = res.error || { message: "daemon request failed", code: 1 };
    throw Object.assign(new Error(e.message), { code: e.code, notSignedIn: e.notSignedIn });
  }
  if (opts.json) {
    // activeMode is null when the page label could not be read, and also when an older daemon did not report it.
    process.stdout.write(JSON.stringify({ prompt, model: res.model, activeMode: res.activeMode || null, response: res.response, durationMs: res.durationMs, timestamp: res.timestamp, sessionUrl: res.sessionUrl || null, ...(res.session ? { session: res.session } : {}) }, null, 2) + "\n");
  } else {
    process.stdout.write(res.response + "\n");
  }
  return 0;
}

async function cmdDaemon(opts) {
  const action = opts.daemonAction;
  if (action === "run") return runDaemon();
  if (action === "start") {
    if (!profileExists()) throw new NotSignedInError();
    const r = await startDaemon();
    let st = r.status;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && st.running && st.browserAlive === false) { await new Promise((res) => setTimeout(res, 300)); st = await daemonStatus(); }
    process.stdout.write((r.started ? "Started" : "Already running") + ": " + daemonLine(st).replace("Daemon: ", "") + "\n");
    return 0;
  }
  if (action === "stop") {
    const r = await stopDaemon();
    process.stdout.write((r.wasRunning ? "Daemon stopped." + (r.forced ? " (forced)" : "") : "Daemon is not running." + (r.staleCleaned ? " Removed stale socket/PID files." : "")) + "\n");
    return 0;
  }
  const st = await daemonStatus();
  if (opts.json) process.stdout.write(JSON.stringify(st, null, 2) + "\n");
  else process.stdout.write(daemonLine(st) + "\nSocket: " + tilde(SOCK_PATH) + "\n");
  return 0;
}

function cmdSessions(opts) {
  if (opts.sessionsAction === "rm") {
    const removed = removeSession(opts.sessionsName);
    if (!removed) { process.stderr.write("gemini-web: no saved session named '" + opts.sessionsName + "'\n"); return 1; }
    process.stdout.write("Removed session '" + opts.sessionsName + "'.\n");
    return 0;
  }
  const data = readSessions();
  const rows = Object.entries(data.sessions).sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)));
  if (opts.json) {
    process.stdout.write(JSON.stringify({ file: SESSIONS_FILE, lastSessionUrl: data.lastSessionUrl, lastSession: data.lastSession, sessions: Object.fromEntries(rows) }, null, 2) + "\n");
    return 0;
  }
  if (!rows.length) process.stdout.write("No saved sessions.\n");
  for (const [name, v] of rows) {
    process.stdout.write(name + "  " + (v.updatedAt ? new Date(v.updatedAt).toLocaleString() : "?") + (v.model ? "  " + v.model : "") + "  " + v.url + "\n");
  }
  if (data.lastSessionUrl) process.stdout.write("Last session: " + (data.lastSession ? data.lastSession + "  " : "") + data.lastSessionUrl + "\n");
  return 0;
}

export async function main(argv, io = process) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) {
    if (e instanceof UsageError) { io.stderr.write("gemini-web: " + e.message + "\n\n" + HELP); return 2; }
    throw e;
  }
  if (opts.help) { io.stdout.write(HELP); return 0; }
  if (opts.version) { io.stdout.write(VERSION + "\n"); return 0; }
  try {
    if (opts.command === "login") return await cmdLogin();
    if (opts.command === "status") return await cmdStatus(opts.json);
    if (opts.command === "daemon") return await cmdDaemon(opts);
    if (opts.command === "sessions") return cmdSessions(opts);
    const stdinText = opts.prompt ? "" : await readStdin(io.stdin);
    const prompt = resolvePrompt(opts, stdinText);
    if (!prompt) { io.stderr.write("gemini-web: no prompt given\n\n" + HELP); return 2; }
    if (opts.daemon && !opts.headed) {
      const files = opts.files.map((f) => path.resolve(f));
      for (const f of files) {
        if (!fs.existsSync(f)) throw Object.assign(new Error("File not found: " + f), { code: 2 });
      }
      return await cmdPromptViaDaemon(opts, prompt, files);
    }
    // One-shot (--no-daemon or --headed): free the profile if the daemon holds it.
    const stopped = await stopDaemon();
    if (stopped.wasRunning) process.stderr.write("gemini-web: stopped the warm daemon so this one-shot run can use the browser profile.\n");
    return await cmdPrompt(opts, prompt);
  } catch (e) {
    io.stderr.write((e instanceof NotSignedInError || e.notSignedIn ? "" : "gemini-web: ") + e.message + "\n");
    return typeof e.code === "number" ? e.code : 1;
  }
}
