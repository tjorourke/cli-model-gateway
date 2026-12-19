// Exit codes, error types and stdout/stderr rendering. Pure: no browser, no filesystem.

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, TIMEOUT: 4, RELOGIN: 41 };

export const ERR = { ERROR: "error", USAGE: "usage", TIMEOUT: "timeout", RELOGIN: "relogin_required" };

export function exitCodeFor(errorCode) {
  switch (errorCode) {
    case ERR.RELOGIN: return EXIT.RELOGIN;
    case ERR.TIMEOUT: return EXIT.TIMEOUT;
    case ERR.USAGE: return EXIT.USAGE;
    default: return EXIT.ERROR;
  }
}

export class CliError extends Error {
  constructor(code, reason, message) { super(message || reason); this.code = code; this.reason = reason; }
}
export class ReloginRequiredError extends CliError {
  constructor(reason = "signed_out") { super(ERR.RELOGIN, reason, reloginMessage(reason)); }
}
export class TimeoutError extends CliError {
  constructor(message, reason = "reply_timeout") { super(ERR.TIMEOUT, reason, message); }
}

export function reloginMessage(reason) {
  const what = reason === "cloudflare_challenge" ? "grok.com is showing a Cloudflare check"
    : reason === "no_profile" ? "no signed-in browser profile yet"
    : "not signed in to grok.com";
  return "Re-login required (" + reason + "): " + what + ". Run 'grok-web login'.";
}

const firstLine = (s) => String(s || "").split("\n")[0].trim();

// Any thrown value -> { code, reason, message } safe to send over the daemon socket.
export function toErrorInfo(e) {
  if (e instanceof CliError) return { code: e.code, reason: e.reason, message: e.message };
  const message = firstLine(e && e.message ? e.message : e) || "unknown error";
  return { code: ERR.ERROR, reason: message, message };
}

export function successJson(result) {
  return { ok: true, response: result.response, model: result.model, durationMs: result.durationMs };
}

export function errorJson(error) {
  return { ok: false, error: error.code, reason: error.reason };
}

// result: { ok:true, response, model, durationMs, note? } | { ok:false, error:{code,reason,message} }
// returns what to print and the exit code.
export function renderResult(result, { json = false } = {}) {
  if (result.ok) {
    return {
      stdout: (json ? JSON.stringify(successJson(result)) : result.response) + "\n",
      stderr: result.note ? "grok-web: " + result.note + "\n" : "",
      exitCode: EXIT.OK,
    };
  }
  const error = result.error || { code: ERR.ERROR, reason: "unknown error", message: "unknown error" };
  return {
    stdout: json ? JSON.stringify(errorJson(error)) + "\n" : "",
    stderr: json ? "" : "grok-web: " + (error.code === ERR.RELOGIN ? reloginMessage(error.reason) : error.message || error.reason) + "\n",
    exitCode: exitCodeFor(error.code),
  };
}
