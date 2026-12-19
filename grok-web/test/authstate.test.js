import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nextAuthState, readAuthState, recordReloginRequired, recordOk, authStatePath } from "../src/authstate.js";
import { ensurePrivateDir } from "../src/paths.js";
import { recordOutcome } from "../src/record.js";
import { ReloginRequiredError, TimeoutError } from "../src/output.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "grok-auth-"));
const mode = (p) => fs.statSync(p).mode & 0o777;
const T1 = new Date("2026-12-19T10:00:00.000Z");
const T2 = new Date("2026-12-19T11:00:00.000Z");
const T3 = new Date("2026-12-19T12:00:00.000Z");

test("pure transitions", () => {
  const first = nextAuthState(null, { type: "relogin_required", reason: "signed_out" }, "A");
  assert.deepEqual(first, { status: "relogin_required", reason: "signed_out", since: "A", notified: false });
  const notified = { ...first, notified: true };
  assert.deepEqual(nextAuthState(notified, { type: "relogin_required", reason: "cloudflare_challenge" }, "B"),
    { status: "relogin_required", reason: "cloudflare_challenge", since: "A", notified: true });
  assert.deepEqual(nextAuthState(notified, { type: "ok" }, "C"), { status: "ok", lastOk: "C" });
  assert.deepEqual(nextAuthState({ status: "ok", lastOk: "C" }, { type: "relogin_required", reason: "signed_out" }, "D"),
    { status: "relogin_required", reason: "signed_out", since: "D", notified: false });
});

test("first failure writes relogin_required with notified:false", () => {
  const dir = path.join(tmp(), "home");
  recordReloginRequired(dir, "cloudflare_challenge", T1);
  assert.deepEqual(JSON.parse(fs.readFileSync(authStatePath(dir), "utf8")),
    { status: "relogin_required", reason: "cloudflare_challenge", since: T1.toISOString(), notified: false });
});

test("repeated failure keeps since and notified", () => {
  const dir = tmp();
  recordReloginRequired(dir, "signed_out", T1);
  recordReloginRequired(dir, "signed_out", T2);
  assert.equal(readAuthState(dir).since, T1.toISOString());
  assert.equal(readAuthState(dir).notified, false);
  // An alerter marks it notified; later failures must not reset that.
  fs.writeFileSync(authStatePath(dir), JSON.stringify({ ...readAuthState(dir), notified: true }));
  const s = recordReloginRequired(dir, "cloudflare_challenge", T3);
  assert.deepEqual(s, { status: "relogin_required", reason: "cloudflare_challenge", since: T1.toISOString(), notified: true });
  assert.deepEqual(readAuthState(dir), s);
});

test("success resets to ok, and the next failure starts a new expiry", () => {
  const dir = tmp();
  recordReloginRequired(dir, "signed_out", T1);
  fs.writeFileSync(authStatePath(dir), JSON.stringify({ ...readAuthState(dir), notified: true }));
  recordOk(dir, T2);
  assert.deepEqual(readAuthState(dir), { status: "ok", lastOk: T2.toISOString() });
  recordReloginRequired(dir, "signed_out", T3);
  assert.deepEqual(readAuthState(dir), { status: "relogin_required", reason: "signed_out", since: T3.toISOString(), notified: false });
});

test("file mode is 0600 and directory mode is 0700; no temp files left behind", () => {
  const dir = path.join(tmp(), "home");
  recordReloginRequired(dir, "signed_out", T1);
  assert.equal(mode(authStatePath(dir)), 0o600);
  assert.equal(mode(dir), 0o700);
  recordOk(dir, T2);
  assert.equal(mode(authStatePath(dir)), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ["auth-state.json"]);
});

test("a looser existing directory and file are tightened", () => {
  const dir = tmp();
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(authStatePath(dir), "{}", { mode: 0o644 });
  fs.chmodSync(authStatePath(dir), 0o644);
  recordOk(dir, T1);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(authStatePath(dir)), 0o600);
  const other = path.join(tmp(), "a", "b");
  ensurePrivateDir(other);
  assert.equal(mode(other), 0o700);
});

test("missing or corrupt state reads as null and is treated as a first failure", () => {
  const dir = tmp();
  assert.equal(readAuthState(dir), null);
  fs.writeFileSync(authStatePath(dir), "not json");
  assert.equal(readAuthState(dir), null);
  assert.equal(recordReloginRequired(dir, "signed_out", T1).notified, false);
});

test("recordOutcome: prompt results drive auth state and the usage log", () => {
  const dir = tmp();
  const base = { startedMs: T1.getTime(), prompt: "hello", requestedModel: null };
  const fail = recordOutcome(dir, { ...base, error: new ReloginRequiredError("cloudflare_challenge") }, T1);
  assert.equal(fail.ok, false);
  assert.deepEqual({ code: fail.error.code, reason: fail.error.reason }, { code: "relogin_required", reason: "cloudflare_challenge" });
  assert.equal(readAuthState(dir).status, "relogin_required");
  // A timeout is not an auth problem: state stays as it was.
  recordOutcome(dir, { ...base, error: new TimeoutError("Timed out") }, T2);
  assert.equal(readAuthState(dir).since, T1.toISOString());
  const ok = recordOutcome(dir, { ...base, response: "Hi", model: "Grok 4" }, T3);
  assert.deepEqual({ ok: ok.ok, response: ok.response, model: ok.model, durationMs: ok.durationMs }, { ok: true, response: "Hi", model: "Grok 4", durationMs: 7200000 });
  assert.deepEqual(readAuthState(dir), { status: "ok", lastOk: T3.toISOString() });
  const lines = fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.ok), [false, false, true]);
  assert.equal(lines[0].error, "relogin_required");
  assert.equal(lines[2].promptChars, 5);
  assert.ok(!JSON.stringify(lines).includes("hello"), "prompt text is never logged");
  assert.equal(mode(path.join(dir, "usage.jsonl")), 0o600);
});
