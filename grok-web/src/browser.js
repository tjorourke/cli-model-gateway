// Browser launch helpers: persistent profile under <home>/profile, installed Chrome preferred.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { HOME_DIR, PROFILE_DIR, ensurePrivateDir } from "./paths.js";

export function chromeInstalled() {
  if (process.platform === "darwin") return fs.existsSync("/Applications/Google Chrome.app");
  if (process.platform === "linux") return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"].some((p) => fs.existsSync(p));
  return false;
}

// Chrome marks a profile as open with a SingletonLock symlink pointing at "<host>-<pid>".
// If a previous run was killed, the lock can be left behind and block (or stall) the next launch.
// Remove it only when the owning process is definitely gone.
export function clearStaleSingletonLock(profileDir = PROFILE_DIR) {
  const lock = path.join(profileDir, "SingletonLock");
  let target;
  try { target = fs.readlinkSync(lock); } catch { return false; }
  const m = /-(\d+)$/.exec(target);
  if (!m) return false;
  const pid = Number(m[1]);
  try { process.kill(pid, 0); return false; } catch (e) { if (e.code !== "ESRCH") return false; }
  for (const n of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { fs.unlinkSync(path.join(profileDir, n)); } catch { /* absent */ }
  }
  return true;
}

export async function launchProfile({ headed }) {
  ensurePrivateDir(HOME_DIR);
  ensurePrivateDir(PROFILE_DIR);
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
      throw new Error("The browser profile " + PROFILE_DIR + " is already open in another grok-web or Chrome window. Close it and try again.");
    }
    if (/Executable doesn't exist/i.test(msg)) {
      throw new Error("No browser found. Install Google Chrome, or run 'npx playwright install chromium' in the grok-web directory.");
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
