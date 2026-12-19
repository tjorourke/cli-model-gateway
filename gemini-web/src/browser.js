// Browser launch helpers: persistent profile, installed Chrome preferred.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

export const HOME = os.homedir();
export const PROFILE_DIR = process.env.GEMINI_WEB_PROFILE || path.join(HOME, ".gemini-web-profile");
export const STATE_DIR = process.env.GEMINI_WEB_STATE || path.join(HOME, ".gemini-web-cli");
export const USAGE_FILE = path.join(STATE_DIR, "usage.jsonl");
export const GEMINI_URL = "https://gemini.google.com/app";
export const NOT_SIGNED_IN = "Not signed in to gemini.google.com — run 'gemini-web login' first.";

export function profileExists() {
  try { return fs.statSync(PROFILE_DIR).isDirectory() && fs.readdirSync(PROFILE_DIR).length > 0; } catch { return false; }
}

export function chromeInstalled() {
  if (process.platform === "darwin") return fs.existsSync("/Applications/Google Chrome.app");
  if (process.platform === "linux") return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"].some((p) => fs.existsSync(p));
  return false;
}

// Chrome marks a profile as open with a SingletonLock symlink pointing at "<host>-<pid>".
// If a previous run was killed, the lock can be left behind and block (or stall) the next launch.
// Remove it only when the owning process is definitely gone.
export function clearStaleSingletonLock() {
  const lock = path.join(PROFILE_DIR, "SingletonLock");
  let target;
  try { target = fs.readlinkSync(lock); } catch { return false; }
  const m = /-(\d+)$/.exec(target);
  if (!m) return false;
  const pid = Number(m[1]);
  try { process.kill(pid, 0); return false; } catch (e) { if (e.code !== "ESRCH") return false; }
  for (const n of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { fs.unlinkSync(path.join(PROFILE_DIR, n)); } catch { /* absent */ }
  }
  return true;
}

export async function launchProfile({ headed }) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  clearStaleSingletonLock();
  const base = {
    headless: !headed,
    viewport: headed ? null : { width: 1400, height: 1000 },
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
    timeout: 45000,
  };
  const errors = [];
  if (chromeInstalled()) {
    try { return { context: await chromium.launchPersistentContext(PROFILE_DIR, { ...base, channel: "chrome" }), browserName: "Google Chrome" }; }
    catch (e) { errors.push("chrome: " + e.message.split("\n")[0]); }
  }
  try { return { context: await chromium.launchPersistentContext(PROFILE_DIR, base), browserName: "Playwright Chromium" }; }
  catch (e) {
    errors.push("chromium: " + e.message.split("\n")[0]);
    const msg = errors.join("; ");
    if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(msg)) {
      throw new Error("The browser profile " + PROFILE_DIR + " is already open in another gemini-web or Chrome window. Close it and try again.");
    }
    if (/Executable doesn't exist/i.test(msg)) {
      throw new Error("No browser found. Install Google Chrome, or run 'npx playwright install chromium' in ~/code/cli-model-gateway/gemini-web.");
    }
    throw new Error("Could not launch the browser: " + msg);
  }
}

export async function firstPage(context) {
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  return page;
}

// Close the browser, but never let a stuck close keep the CLI alive.
export async function closeContext(context, ms = 10000) {
  await Promise.race([context.close().catch(() => {}), new Promise((r) => setTimeout(r, ms).unref())]);
}

export function isGoogleSignInUrl(url) {
  try { return /(^|\.)accounts\.google\.com$/.test(new URL(url).hostname); } catch { return false; }
}
