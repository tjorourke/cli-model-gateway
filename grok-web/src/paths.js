// Where grok-web keeps its state. Everything lives under one private directory
// (~/.grok-web-cli, or $GROK_WEB_HOME) so state files sit beside the browser profile.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function homeDir(env = process.env) {
  return env.GROK_WEB_HOME || path.join(os.homedir(), ".grok-web-cli");
}

export const HOME_DIR = homeDir();
export const PROFILE_DIR = path.join(HOME_DIR, "profile");
export const USAGE_FILE = path.join(HOME_DIR, "usage.jsonl");
export const SOCK_PATH = path.join(HOME_DIR, "daemon.sock");
export const PID_PATH = path.join(HOME_DIR, "daemon.pid");
export const LOG_PATH = path.join(HOME_DIR, "daemon.log");

// Create dir with mode 0700, or tighten it to 0700 if it already exists with another mode.
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

// Tighten an existing directory without creating it (used by read-only commands).
export function tightenIfExists(dir) {
  try {
    if (fs.statSync(dir).isDirectory() && (fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  } catch { /* absent */ }
}

export function profileExists(dir = PROFILE_DIR) {
  try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0; } catch { return false; }
}
