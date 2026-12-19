// Record the outcome of one prompt: auth-state.json transition + usage log line.
// Shared by one-shot runs and the daemon. Returns the result object the CLI renders.
import path from "node:path";
import { recordOk, recordReloginRequired } from "./authstate.js";
import { appendUsage } from "./usage.js";
import { ERR, toErrorInfo } from "./output.js";

// o: { startedMs, prompt, requestedModel, response?, model?, note?, error? (thrown value) }
export function recordOutcome(dir, o, now = new Date()) {
  const durationMs = Math.max(0, now.getTime() - o.startedMs);
  const error = o.error ? toErrorInfo(o.error) : null;
  const ok = !error;
  const warnings = [];
  try {
    if (ok) recordOk(dir, now);
    else if (error.code === ERR.RELOGIN) recordReloginRequired(dir, error.reason, now);
  } catch (e) { warnings.push("could not write auth-state.json: " + e.message); }
  try {
    appendUsage(path.join(dir, "usage.jsonl"), {
      timestamp: new Date(o.startedMs).toISOString(),
      model: o.requestedModel || "default",
      activeModel: o.model || null,
      promptChars: String(o.prompt || "").length,
      responseChars: ok ? String(o.response || "").length : 0,
      durationMs,
      ok,
      ...(ok ? {} : { error: error.code, reason: error.code === ERR.RELOGIN ? error.reason : undefined }),
    });
  } catch (e) { warnings.push("could not write usage log: " + e.message); }
  if (ok) return { ok: true, response: o.response, model: o.model || o.requestedModel || "default", durationMs, note: o.note || null, warnings };
  return { ok: false, error, durationMs, warnings };
}
