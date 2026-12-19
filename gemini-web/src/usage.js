// Usage log (~/.gemini-web-cli/usage.jsonl) reading and counting.
import fs from "node:fs";
import path from "node:path";

export const LIMITS = { proPer4h: 25, thinkingPerDay: 300 };
export const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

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
  // The log holds session URLs: keep it, and a directory created for it, private.
  // The modes only apply on creation; scripts/install-macos.sh fixes existing files.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
}

function sameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// Counts successful prompts. Mode is the mode that was active in the Gemini UI when known,
// otherwise the requested mode. "pro" matches any active label containing "pro".
export function summariseUsage(entries, now = new Date()) {
  const nowMs = now.getTime();
  let proLast4h = 0, thinkingToday = 0, totalToday = 0, total = 0, failed = 0;
  let oldestProIn4h = null;
  for (const e of entries) {
    const ts = Date.parse(e.timestamp);
    if (!Number.isFinite(ts)) continue;
    if (e.ok === false) { failed++; continue; }
    total++;
    const d = new Date(ts);
    if (sameLocalDay(d, now)) totalToday++;
    // Count the requested mode, or the mode the UI showed as active.
    const label = (String(e.activeMode || "") + " " + String(e.mode || "")).toLowerCase();
    if (label.includes("pro") && ts > nowMs - FOUR_HOURS_MS && ts <= nowMs + 60000) {
      proLast4h++;
      if (oldestProIn4h === null || ts < oldestProIn4h) oldestProIn4h = ts;
    }
    if (label.includes("thinking") && sameLocalDay(d, now)) thinkingToday++;
  }
  return {
    proLast4h, thinkingToday, totalToday, total, failed,
    proLimit: LIMITS.proPer4h,
    thinkingLimit: LIMITS.thinkingPerDay,
    nextProSlotAt: proLast4h >= LIMITS.proPer4h && oldestProIn4h ? new Date(oldestProIn4h + FOUR_HOURS_MS).toISOString() : null,
  };
}
