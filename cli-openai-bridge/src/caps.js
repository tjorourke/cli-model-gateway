// Optional in-memory sliding-window caps per model, e.g. "gemini-carbon=10/5h".

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseCaps(spec) {
  const caps = new Map();
  if (!spec || !spec.trim()) return caps;
  for (const entry of spec.split(',')) {
    if (!entry.trim()) continue;
    const match = /^\s*([^=\s]+)\s*=\s*(\d+)\s*\/\s*(\d+)\s*([smhd])\s*$/i.exec(entry);
    if (!match) throw new Error(`Invalid BRIDGE_CAPS entry: "${entry.trim()}" (expected model=count/window, e.g. gemini-neon=30/5h)`);
    caps.set(match[1].toLowerCase(), {
      limit: Number(match[2]),
      windowMs: Number(match[3]) * UNIT_MS[match[4].toLowerCase()],
    });
  }
  return caps;
}

export class Caps {
  constructor(spec, now = Date.now) {
    this.caps = parseCaps(spec);
    this.now = now;
    this.hits = new Map();
  }

  /** Records a call and returns true, or returns false if the cap is exceeded. */
  tryAcquire(model) {
    const cap = this.caps.get(model);
    if (!cap) return true;
    const now = this.now();
    const recent = (this.hits.get(model) ?? []).filter((t) => t > now - cap.windowMs);
    const allowed = recent.length < cap.limit;
    if (allowed) recent.push(now);
    this.hits.set(model, recent);
    return allowed;
  }
}
