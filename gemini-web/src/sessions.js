// Named Gemini sessions and the most recent session URL (~/.gemini-web-cli/sessions.json, mode 0600).
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./browser.js";

export const SESSIONS_FILE = path.join(STATE_DIR, "sessions.json");

export function readSessions(file = SESSIONS_FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      lastSessionUrl: typeof j.lastSessionUrl === "string" ? j.lastSessionUrl : null,
      lastSession: typeof j.lastSession === "string" ? j.lastSession : null,
      sessions: j.sessions && typeof j.sessions === "object" ? j.sessions : {},
    };
  } catch {
    return { lastSessionUrl: null, lastSession: null, sessions: {} };
  }
}

export function writeSessions(data, file = SESSIONS_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function isSessionUrl(url) {
  try { return /\/sessions\/[^/?#]+/.test(new URL(url).pathname) || /\/app\/[0-9a-f]{8,}/.test(new URL(url).pathname); } catch { return false; }
}

// Compare session URLs ignoring trailing slash, query and fragment.
export function sameSessionUrl(a, b) {
  if (!a || !b) return false;
  const norm = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ""); } catch { return String(u); } };
  return norm(a) === norm(b);
}

// Record the session a prompt ended on. name is the --session name, if any.
export function recordSession({ url, name = null, model = null }, file = SESSIONS_FILE) {
  if (!isSessionUrl(url)) return readSessions(file);
  const data = readSessions(file);
  data.lastSessionUrl = url;
  data.lastSession = name;
  if (name) data.sessions[name] = { url, updatedAt: new Date().toISOString(), model: model || null };
  writeSessions(data, file);
  return data;
}

export function removeSession(name, file = SESSIONS_FILE) {
  const data = readSessions(file);
  if (!Object.prototype.hasOwnProperty.call(data.sessions, name)) return false;
  delete data.sessions[name];
  if (data.lastSession === name) data.lastSession = null;
  writeSessions(data, file);
  return true;
}
