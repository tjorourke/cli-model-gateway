import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseUsageLog, summariseUsage, appendUsage, readUsageLog } from "../src/usage.js";

const now = new Date(2026, 11, 18, 15, 0, 0); // local time
const ago = (ms) => new Date(now.getTime() - ms).toISOString();
const H = 3600 * 1000;

test("parseUsageLog skips blank and malformed lines", () => {
  const e = parseUsageLog('{"a":1}\n\nnot json\n{"b":2}\n');
  assert.equal(e.length, 2);
});

test("rolling 4h Pro count and today's Thinking count", () => {
  const entries = [
    { timestamp: ago(1 * H), mode: "pro", ok: true },
    { timestamp: ago(3.9 * H), mode: "default", activeMode: "Pro", ok: true },
    { timestamp: ago(4.5 * H), mode: "pro", ok: true },          // outside 4h window
    { timestamp: ago(0.5 * H), mode: "pro", ok: false },         // failed, not counted
    { timestamp: ago(2 * H), mode: "thinking", ok: true },
    { timestamp: new Date(2026, 11, 18, 0, 30).toISOString(), mode: "default", activeMode: "Thinking", ok: true },
    { timestamp: new Date(2026, 11, 17, 23, 30).toISOString(), mode: "thinking", ok: true }, // yesterday
    { timestamp: ago(1 * H), mode: "fast", activeMode: "Fast", ok: true },
  ];
  const s = summariseUsage(entries, now);
  assert.equal(s.proLast4h, 2);
  assert.equal(s.thinkingToday, 2);
  assert.equal(s.proLimit, 25);
  assert.equal(s.thinkingLimit, 300);
  assert.equal(s.failed, 1);
});

test("append and read round trip", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-usage-"));
  const file = path.join(dir, "nested", "usage.jsonl");
  appendUsage(file, { timestamp: now.toISOString(), mode: "pro", ok: true });
  appendUsage(file, { timestamp: now.toISOString(), mode: "fast", ok: true });
  const e = readUsageLog(file);
  assert.equal(e.length, 2);
  assert.equal(summariseUsage(e, now).proLast4h, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the usage log and its directory are created private (0600 / 0700)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-usage-"));
  const old = process.umask(0o022); // the default umask would give 0644 / 0755
  try {
    const file = path.join(dir, ".gemini-web-cli", "usage.jsonl");
    appendUsage(file, { timestamp: now.toISOString(), mode: "pro", ok: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  } finally {
    process.umask(old);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing log reads as empty", () => {
  assert.deepEqual(readUsageLog("/nonexistent/usage.jsonl"), []);
});
