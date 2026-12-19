// auth-state.json: the alert state an external alerter can watch.
//   {"status":"relogin_required","reason":"...","since":"<ISO>","notified":false}
//   {"status":"ok","lastOk":"<ISO>"}
// nextAuthState is pure; the read/write helpers take the directory as an argument.
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./paths.js";

export const AUTH_STATE_FILE = "auth-state.json";
export const RELOGIN_REQUIRED = "relogin_required";

export function authStatePath(dir) { return path.join(dir, AUTH_STATE_FILE); }

// event: { type: "relogin_required", reason } | { type: "ok" }
export function nextAuthState(prev, event, nowIso) {
  if (event.type === "ok") return { status: "ok", lastOk: nowIso };
  if (event.type === RELOGIN_REQUIRED) {
    const again = !!prev && prev.status === RELOGIN_REQUIRED;
    return {
      status: RELOGIN_REQUIRED,
      reason: event.reason || "unknown",
      // Keep since/notified across repeated failures so an alerter notifies once per expiry.
      since: again && typeof prev.since === "string" ? prev.since : nowIso,
      notified: again && typeof prev.notified === "boolean" ? prev.notified : false,
    };
  }
  throw new Error("unknown auth event: " + event.type);
}

export function readAuthState(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(authStatePath(dir), "utf8"));
    return j && typeof j === "object" && typeof j.status === "string" ? j : null;
  } catch { return null; }
}

// Atomic write: temp file (0600) in the same directory, then rename.
export function writeAuthState(dir, state) {
  ensurePrivateDir(dir);
  const file = authStatePath(dir);
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return state;
}

export function recordReloginRequired(dir, reason, now = new Date()) {
  return writeAuthState(dir, nextAuthState(readAuthState(dir), { type: RELOGIN_REQUIRED, reason }, now.toISOString()));
}

export function recordOk(dir, now = new Date()) {
  return writeAuthState(dir, nextAuthState(readAuthState(dir), { type: "ok" }, now.toISOString()));
}
