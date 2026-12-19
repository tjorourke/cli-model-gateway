import { test } from "node:test";
import assert from "node:assert/strict";
import { EXIT, ERR, exitCodeFor, renderResult, toErrorInfo, ReloginRequiredError, TimeoutError } from "../src/output.js";

test("exit code mapping", () => {
  assert.deepEqual(EXIT, { OK: 0, ERROR: 1, USAGE: 2, TIMEOUT: 4, RELOGIN: 41 });
  assert.equal(exitCodeFor("relogin_required"), 41);
  assert.equal(exitCodeFor("timeout"), 4);
  assert.equal(exitCodeFor("usage"), 2);
  assert.equal(exitCodeFor("error"), 1);
  assert.equal(exitCodeFor("anything_else"), 1);
  assert.equal(exitCodeFor(undefined), 1);
});

test("thrown errors map to codes and reasons", () => {
  assert.deepEqual(toErrorInfo(new ReloginRequiredError("cloudflare_challenge")).code, ERR.RELOGIN);
  assert.equal(toErrorInfo(new ReloginRequiredError("cloudflare_challenge")).reason, "cloudflare_challenge");
  assert.equal(toErrorInfo(new ReloginRequiredError()).reason, "signed_out");
  const t = toErrorInfo(new TimeoutError("Timed out waiting for the Grok reply"));
  assert.equal(t.code, "timeout");
  assert.equal(exitCodeFor(t.code), 4);
  const g = toErrorInfo(new Error("boom\n  at stack line"));
  assert.deepEqual(g, { code: "error", reason: "boom", message: "boom" });
});

test("success: --json prints exactly {ok,response,model,durationMs} on one line", () => {
  const r = renderResult({ ok: true, response: "Hi\nthere", model: "Grok 4", durationMs: 1234, note: null, warnings: [] }, { json: true });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout.trimEnd().split("\n").length, 1);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, response: "Hi\nthere", model: "Grok 4", durationMs: 1234 });
  assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ["ok", "response", "model", "durationMs"]);
});

test("success: plain text on stdout, model note on stderr", () => {
  const r = renderResult({ ok: true, response: "Hi there", model: "Auto", durationMs: 5, note: "model 'x' not offered; using the current model" });
  assert.equal(r.stdout, "Hi there\n");
  assert.match(r.stderr, /^grok-web: model 'x' not offered/);
  assert.equal(r.exitCode, 0);
});

test("relogin error: --json shape and exit 41", () => {
  const error = toErrorInfo(new ReloginRequiredError("cloudflare_challenge"));
  const r = renderResult({ ok: false, error }, { json: true });
  assert.equal(r.exitCode, 41);
  assert.equal(r.stderr, "");
  assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: "relogin_required", reason: "cloudflare_challenge" });
});

test("relogin error: plain message tells Tom to run grok-web login", () => {
  const r = renderResult({ ok: false, error: toErrorInfo(new ReloginRequiredError("signed_out")) });
  assert.equal(r.exitCode, 41);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /signed_out/);
  assert.match(r.stderr, /Run 'grok-web login'/);
});

test("timeout and generic errors: --json shape and exit codes", () => {
  const t = renderResult({ ok: false, error: toErrorInfo(new TimeoutError("Timed out waiting for the Grok reply")) }, { json: true });
  assert.equal(t.exitCode, 4);
  assert.deepEqual(JSON.parse(t.stdout), { ok: false, error: "timeout", reason: "reply_timeout" });
  const g = renderResult({ ok: false, error: toErrorInfo(new Error("browser exploded")) }, { json: true });
  assert.equal(g.exitCode, 1);
  assert.deepEqual(JSON.parse(g.stdout), { ok: false, error: "error", reason: "browser exploded" });
  const plain = renderResult({ ok: false, error: toErrorInfo(new Error("browser exploded")) });
  assert.equal(plain.stderr, "grok-web: browser exploded\n");
});
