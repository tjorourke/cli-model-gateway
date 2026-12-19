// Optional sliding-window caps per model, e.g. "gemini-carbon=10/5h". Acquisitions
// can be persisted to a state file so that a restart does not reset the windows.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MODELS } from './models.js';

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// Tolerated clock skew for persisted timestamps that lie in the future.
const FUTURE_SKEW_MS = 60_000;

/**
 * Parse BRIDGE_CAPS. Throws on anything doubtful, so a typo cannot silently leave a
 * model uncapped. A count of 0 is allowed and blocks the model locally.
 */
export function parseCaps(spec) {
  const caps = new Map();
  if (!spec || !spec.trim()) return caps;
  for (const entry of spec.split(',')) {
    if (!entry.trim()) continue;
    const invalid = (why) => new Error(`Invalid BRIDGE_CAPS entry "${entry.trim()}": ${why}`);
    const match = /^\s*([^=\s]+)\s*=\s*(\d+)\s*\/\s*(\d+)\s*([smhd])\s*$/i.exec(entry);
    if (!match) throw invalid('expected model=count/window, e.g. gemini-neon=30/5h');
    const model = match[1].toLowerCase();
    const limit = Number(match[2]);
    const windowMs = Number(match[3]) * UNIT_MS[match[4].toLowerCase()];
    if (!Object.hasOwn(MODELS, model)) {
      throw invalid(`unknown model "${match[1]}" (known: ${Object.keys(MODELS).join(', ')})`);
    }
    if (caps.has(model)) throw invalid(`model "${model}" is listed more than once`);
    if (!Number.isSafeInteger(limit)) throw invalid('the count is too large');
    if (!Number.isSafeInteger(windowMs)) throw invalid('the window is too large');
    if (windowMs <= 0) throw invalid('the window must be greater than zero');
    caps.set(model, { limit, windowMs });
  }
  return caps;
}

export class Caps {
  /**
   * now        clock (default Date.now)
   * stateFile  where acquisitions are persisted; omit to keep them in memory only
   */
  constructor(spec, { now = Date.now, stateFile } = {}) {
    this.caps = parseCaps(spec);
    this.now = now;
    this.stateFile = this.caps.size > 0 ? stateFile : undefined;
    this.hits = new Map();
    if (this.stateFile) this.#load();
  }

  #recent(model, cap, now) {
    return (this.hits.get(model) ?? []).filter((t) => t > now - cap.windowMs);
  }

  /** True when a call would be allowed right now. Records nothing. */
  available(model) {
    const cap = this.caps.get(model);
    if (!cap) return true;
    return this.#recent(model, cap, this.now()).length < cap.limit;
  }

  /** Records a call and returns true, or returns false if the cap is exceeded. */
  tryAcquire(model) {
    const cap = this.caps.get(model);
    if (!cap) return true;
    const now = this.now();
    const recent = this.#recent(model, cap, now);
    const allowed = recent.length < cap.limit;
    if (allowed) recent.push(now);
    this.hits.set(model, recent);
    if (allowed) this.#save();
    return allowed;
  }

  /** Reload unexpired entries. A missing, unreadable or corrupt file means no history. */
  #load() {
    let state;
    try {
      state = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch {
      return;
    }
    const hits = state && typeof state === 'object' ? state.hits : undefined;
    if (!hits || typeof hits !== 'object' || Array.isArray(hits)) return;
    const now = this.now();
    for (const [model, cap] of this.caps) {
      const times = Object.hasOwn(hits, model) ? hits[model] : undefined;
      if (!Array.isArray(times)) continue;
      const kept = times
        .filter((t) => Number.isSafeInteger(t) && t > now - cap.windowMs && t <= now + FUTURE_SKEW_MS)
        .sort((a, b) => a - b);
      if (kept.length > 0) this.hits.set(model, kept);
    }
  }

  /** Atomic replace (tmp + rename), file 0600 in a 0700 directory. Failures are not fatal. */
  #save() {
    if (!this.stateFile) return;
    const dir = path.dirname(this.stateFile);
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 }); // an existing directory is left as it is
      writeFileSync(tmp, JSON.stringify({ version: 1, hits: Object.fromEntries(this.hits) }), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.stateFile);
    } catch {
      // The caps still work in memory for this process.
    }
  }
}
