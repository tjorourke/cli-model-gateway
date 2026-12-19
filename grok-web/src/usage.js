// Usage log (<home>/usage.jsonl): one JSON line per prompt. No prompt or reply text is stored.
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./paths.js";

export function parseUsageLog(text) {
  const entries = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t);
      if (e && typeof e === "object") entries.push(e);
    } catch { /* skip malformed lines */ }
  }
  return entries;
}

export function readUsageLog(file) {
  try { return parseUsageLog(fs.readFileSync(file, "utf8")); } catch { return []; }
}

export function appendUsage(file, entry) {
  ensurePrivateDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
}

function sameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function summariseUsage(entries, now = new Date()) {
  let ok = 0, failed = 0, okToday = 0;
  for (const e of entries) {
    const ts = Date.parse(e.timestamp);
    if (!Number.isFinite(ts)) continue;
    if (e.ok === false) { failed++; continue; }
    ok++;
    if (sameLocalDay(new Date(ts), now)) okToday++;
  }
  return { entries: entries.length, ok, failed, okToday };
}
