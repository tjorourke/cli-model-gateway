// Spawning the CLIs (no shell, prompt on stdin) and turning their output into text.

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clientClosed, rateLimited, unavailable } from './errors.js';
import { MODELS } from './models.js';

// Classification only looks at stderr and structured error fields, never at answer text.
const RATE_LIMIT_RE = /rate[\s_-]?limit|quota|usage limit|limit reached|resource[\s_-]?exhausted|too many requests|\b429\b/i;
const AUTH_RE = /not signed in|not logged in|sign in|log ?in|unauthori[sz]ed|authenticat|invalid api key|\b401\b|\b403\b/i;
const KILL_GRACE_MS = 2000;
// How long to wait for the pipes to close once the CLI itself has exited.
const PIPE_DRAIN_MS = 500;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// Kill functions of the CLIs that are currently running, for shutdown.
const active = new Set();

/**
 * Last resort, registered on process 'exit': SIGKILL the process group of every CLI
 * that is still running. Synchronous, so it also works when the bridge exits through
 * process.exit() or an uncaught exception. Each CLI leads its own group (detached),
 * so nothing else would stop it.
 */
export function killActiveSync() {
  for (const entry of active) entry.signal('SIGKILL');
}
process.on('exit', killActiveSync);

/** Signal a whole process group, falling back to the single process. Never throws. */
function signalGroup(child, sig) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }
}

/**
 * Stop every running CLI: SIGTERM to each process group, then SIGKILL to whatever
 * is left after `graceMs`. Resolves once all of them have been reaped.
 */
export async function terminateActive(graceMs = KILL_GRACE_MS) {
  if (active.size === 0) return;
  const entries = [...active];
  for (const entry of entries) entry.signal('SIGTERM');
  let timer;
  const grace = new Promise((resolve) => {
    timer = setTimeout(resolve, graceMs);
  });
  await Promise.race([Promise.all(entries.map((entry) => entry.exited)), grace]);
  clearTimeout(timer);
  // Descendants may have ignored SIGTERM even when the CLI itself has exited.
  for (const entry of entries) if (active.has(entry)) entry.signal('SIGKILL');
}

/**
 * Run a binary without a shell, writing `input` to stdin. The child leads its own
 * process group, so a timeout, an abort or an output overflow stops its descendants too.
 * `env` replaces the inherited environment when given. `onStdout` sees each stdout chunk
 * as it arrives (the usage poller uses it to stop the CLI as soon as it has its answer).
 * Resolves (never rejects) with
 * { code, signal, stdout, stderr, timedOut, aborted, overflow, spawnError }, even
 * when a descendant keeps the output pipes open after the CLI has exited.
 */
export function runCli({ bin, args, input, cwd, env, timeoutMs, idleTimeoutMs = null, signal, onStdout, maxOutputBytes = MAX_OUTPUT_BYTES }) {
  return new Promise((resolve) => {
    const base = { code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, overflow: false };
    let child;
    try {
      // Never send a bridge child or usage poll back through a client gateway.
      const directEnv = { ...(env ?? process.env) };
      for (const key of ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_CUSTOM_HEADERS']) {
        delete directEnv[key];
      }
      child = spawn(bin, args, { cwd, env: directEnv, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ...base, spawnError: error });
      return;
    }

    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let overflow = false;
    let spawnError = null;
    let killing = false;
    let killTimer = null;
    let drainTimer = null;
    let exit = null;
    let settled = false;
    let markExited;
    const entry = {
      signal: (sig) => signalGroup(child, sig),
      exited: new Promise((done) => {
        markExited = done;
      }),
    };
    active.add(entry);

    const kill = () => {
      if (killing || exit) return;
      killing = true;
      signalGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    let idleTimer = null;
    const resetIdle = () => {
      if (!(idleTimeoutMs > 0) || idleTimeoutMs >= timeoutMs || killing || exit || settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        kill();
      }, idleTimeoutMs);
    };
    resetIdle();
    const onAbort = () => {
      aborted = true;
      kill();
    };

    const finish = (pipesClosed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
      // Leftover descendants: after a forced stop, or when something still holds the pipes.
      if (child.pid && (killing || !pipesClosed)) signalGroup(child, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      active.delete(entry);
      markExited();
      resolve({
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        aborted,
        overflow,
        spawnError,
      });
    };

    const collect = (chunks, chunk, total) => {
      if (overflow) return total;
      if (total + chunk.length > maxOutputBytes) {
        overflow = true;
        kill();
        return total;
      }
      chunks.push(chunk);
      return total + chunk.length;
    };
    child.stdout.on('data', (chunk) => {
      resetIdle();
      outBytes = collect(out, chunk, outBytes);
      onStdout?.(chunk);
    });
    child.stderr.on('data', (chunk) => {
      resetIdle();
      errBytes = collect(err, chunk, errBytes);
    });
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdin.on('error', () => {}); // EPIPE if the child exits before reading stdin
    child.on('error', (error) => {
      spawnError = error;
      if (!child.pid) finish(true); // never started, so there will be no exit
    });
    child.on('exit', (code, sig) => {
      exit = { code, signal: sig };
      // Do not wait for the full grace period once the CLI itself is gone.
      if (killing) {
        clearTimeout(killTimer);
        signalGroup(child, 'SIGKILL');
      }
      drainTimer = setTimeout(() => finish(false), PIPE_DRAIN_MS);
    });
    child.on('close', (code, sig) => {
      exit ??= { code, signal: sig };
      finish(true);
    });

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdin.end(input);
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The JSON objects of an NDJSON text; lines that are not JSON objects are skipped. */
export function parseNdjson(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const value = parseJson(line);
    if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value);
  }
  return out;
}

function num(value) {
  return Number.isFinite(value) ? value : 0;
}

/** Map whatever usage shape the CLI reports to OpenAI usage. Zeros when absent. */
export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  }
  const prompt =
    num(usage.prompt_tokens) ||
    num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens) ||
    num(usage.promptTokens) ||
    num(usage.inputTokens);
  const completion =
    num(usage.completion_tokens) || num(usage.output_tokens) || num(usage.completionTokens) || num(usage.outputTokens);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/**
 * Build the HttpError for a failed run. Messages are fixed strings: CLI output is
 * only used for classification and is never echoed back or logged. Only stderr and
 * `detail` (a structured error field of the CLI's JSON) are inspected, never stdout.
 */
function failure(provider, result, detail = '') {
  const name = { gemini: 'gemini-web', claude: 'claude', codex: 'codex', grok: 'grok-web' }[provider];
  const text = `${result.stderr}\n${detail}`;

  if (result.spawnError) {
    if (result.spawnError.code === 'ENOENT') {
      return unavailable(`${name} CLI binary was not found`, 'cli_not_found');
    }
    return unavailable(`${name} CLI could not be started`, 'cli_spawn_failed');
  }
  if (result.timedOut) return unavailable(`${name} CLI timed out and was stopped`, 'cli_timeout');
  if (result.aborted) return clientClosed(`${name} CLI was stopped because the client disconnected`, 'client_closed');
  if (result.overflow) return unavailable(`${name} CLI produced too much output and was stopped`, 'cli_output_too_large');
  if (RATE_LIMIT_RE.test(text)) {
    return rateLimited(`${name} CLI reported a rate limit or usage limit`, 'rate_limit_exceeded');
  }
  if (provider === 'gemini' && result.code === 3) {
    return unavailable('gemini-web is not signed in', 'cli_not_signed_in');
  }
  if (provider === 'gemini' && result.code === 4) {
    return unavailable('gemini-web timed out', 'cli_timeout');
  }
  if (provider === 'grok' && (result.code === 4 || detail === 'timeout')) {
    return unavailable('grok-web timed out', 'cli_timeout');
  }
  if (AUTH_RE.test(text)) return unavailable(`${name} CLI is not signed in`, 'cli_not_signed_in');
  if (result.code === 0) return unavailable(`${name} CLI returned output that could not be read`, 'cli_bad_output');
  return unavailable(`${name} CLI failed`, 'cli_error');
}

// gemini-web --json reports the mode read from the page in "activeMode": the picker
// label (for example "Gemini 4 Carbon", or "Pro" on consumer accounts), or null when
// it could not be read. gemini-web keeps the current mode when the requested one
// cannot be selected, so the label is checked. "model" falls back to the requested
// name when the label is unknown, so it is only used for an older gemini-web that
// does not report "activeMode" at all.
const GEMINI_MODE_LABELS = {
  carbon: /\b(carbon|pro)\b/i,
  neon: /\b(neon|thinking)\b/i,
  hydrogen: /\b(hydrogen|fast)\b/i,
};

export function geminiModeMatches(cliModel, reported) {
  return typeof reported === 'string' && GEMINI_MODE_LABELS[cliModel]?.test(reported) === true;
}

/** The mode label to check in gemini-web's JSON: "activeMode" when present, even if null. */
export function geminiReportedMode(json) {
  return Object.hasOwn(json, 'activeMode') ? json.activeMode : json.model;
}

// gemini-web's own reply timeout in seconds. With its setup time it stays below the
// bridge's 120 s BRIDGE_TIMEOUT_MS, so gemini-web reports a clean timeout (exit 4)
// before the bridge has to kill it.
export const GEMINI_WEB_TIMEOUT_SEC = 100;

// grok-web's own reply timeout in seconds, below the bridge's 120 s for the same reason.
export const GROK_WEB_TIMEOUT_SEC = 100;
// grok-web exit code for "re-login required": signed out, no browser profile yet, or a
// Cloudflare challenge in the way. With --json it also prints
// {"ok":false,"error":"relogin_required","reason":"..."}.
export const GROK_WEB_EXIT_RELOGIN = 41;

const normLabel = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * grok-web --json reports in "model" the label read from the grok.com model picker, or
 * the requested name when the label could not be read. It keeps the current model when
 * the requested one is not offered, so the label is checked, the same way grok-web
 * itself compares labels ("Expert" matches "Grok 4 Expert").
 */
export function grokModelMatches(cliModel, reported) {
  return typeof reported === 'string' && normLabel(cliModel) !== '' && normLabel(reported).includes(normLabel(cliModel));
}

const PROVIDERS = {
  gemini: {
    binEnv: 'GEMINI_WEB_BIN',
    defaultBin: 'gemini-web',
    args: (cliModel) => ['--model', cliModel, '--json', '--timeout', String(GEMINI_WEB_TIMEOUT_SEC)],
    async parse(result, _outFile, cliModel) {
      if (result.code !== 0) throw failure('gemini', result);
      const json = parseJson(result.stdout);
      if (!json || typeof json.response !== 'string') throw failure('gemini', result);
      if (!geminiModeMatches(cliModel, geminiReportedMode(json))) {
        throw unavailable('gemini-web answered with a different model from the one requested', 'gemini_model_mismatch');
      }
      return { text: json.response, usage: mapUsage(json.usage) };
    },
  },
  grok: {
    binEnv: 'GROK_WEB_BIN',
    defaultBin: 'grok-web',
    // The model choice persists in the grok.com profile between prompts, so --model is
    // always passed explicitly.
    args: (cliModel) => ['--model', cliModel, '--json', '--timeout', String(GROK_WEB_TIMEOUT_SEC)],
    async parse(result, _outFile, cliModel) {
      const json = parseJson(result.stdout);
      const isObject = json !== null && typeof json === 'object' && !Array.isArray(json);
      // "error" is one of grok-web's fixed codes: relogin_required, timeout, usage, error.
      const error = isObject && json.ok === false && typeof json.error === 'string' ? json.error : '';
      if (result.code === GROK_WEB_EXIT_RELOGIN || error === 'relogin_required') {
        // 503, so that agentgateway evicts the target and fails over until someone logs in again.
        throw unavailable('grok-web needs a new login (run: grok-web login)', 'grok_relogin_required');
      }
      if (result.code !== 0 || error) throw failure('grok', { ...result, code: result.code || 1 }, error);
      if (!isObject || json.ok !== true || typeof json.response !== 'string') throw failure('grok', result);
      if (!grokModelMatches(cliModel, json.model)) {
        throw unavailable('grok-web answered with a different model from the one requested', 'grok_model_mismatch');
      }
      return { text: json.response, usage: mapUsage(json.usage) };
    },
  },
  claude: {
    binEnv: 'CLAUDE_BIN',
    defaultBin: 'claude',
    // --tools "", --no-session-persistence and --strict-mcp-config are all confirmed in
    // `claude --help`. --strict-mcp-config without --mcp-config means that no MCP server
    // from the user's or a project's settings is loaded.
    // Every Claude run uses stream-json with partial messages so tokens arrive on stdout
    // continuously (resetting the activity idle timer) and rate_limit_event lines are
    // always visible for gated profiles.
    args: (cliModel) => [
      '-p', '--model', cliModel,
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', '', '--no-session-persistence', '--strict-mcp-config',
    ],
    async parse(result) {
      let json = parseNdjson(result.stdout).findLast((event) => event.type === 'result');
      if (!json) {
        json = parseJson(result.stdout);
        if (Array.isArray(json)) json = json.findLast((item) => item && item.type === 'result');
      }
      const resultText = json && typeof json.result === 'string' ? json.result : '';
      if (result.code !== 0 || !json || json.is_error === true) throw failure('claude', result, resultText);
      if (typeof json.result !== 'string') throw failure('claude', result);
      return { text: json.result, usage: mapUsage(json.usage) };
    },
  },
  codex: {
    binEnv: 'CODEX_BIN',
    defaultBin: 'codex',
    // --ignore-user-config is confirmed in `codex exec --help` (codex-cli 0.174.0): "Do not
    // load $CODEX_HOME/config.toml; auth still uses CODEX_HOME". So MCP servers and other
    // settings from the user's config are not loaded, and the ChatGPT login still works.
    args: (cliModel, outFile) => [
      'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-s', 'read-only', '-m', cliModel, '-o', outFile, '-',
    ],
    async parse(result, outFile) {
      if (result.code !== 0) throw failure('codex', result);
      let text;
      try {
        text = await readFile(outFile, 'utf8');
      } catch {
        throw failure('codex', result);
      }
      if (text.trim() === '') throw failure('codex', result);
      return { text: text.replace(/\r?\n$/, ''), usage: mapUsage(undefined) };
    },
  },
};

/** Pass every rate_limit_event of a claude stream-json output to `onRateLimit`. */
export function reportRateLimits(stdout, onRateLimit) {
  if (!onRateLimit) return;
  for (const event of parseNdjson(stdout)) {
    if (event.type === 'rate_limit_event' && event.rate_limit_info && typeof event.rate_limit_info === 'object') {
      onRateLimit(event.rate_limit_info);
    }
  }
}

/**
 * Run `prompt` through the CLI for `model`. Returns { text, usage } or throws HttpError.
 * `run` is the injectable low-level runner (defaults to a real spawn).
 * `childEnv` replaces the inherited environment of the CLI (claude profiles);
 * `claude` holds per-run claude options: { stream, onRateLimit }.
 */
export async function complete({ model, prompt, env, timeoutMs, idleTimeoutMs = null, signal, run = runCli, childEnv, claude }) {
  const { provider, cliModel } = MODELS[model];
  const spec = PROVIDERS[provider];
  const bin = env[spec.binEnv] || spec.defaultBin;
  const options = provider === 'claude' ? (claude ?? {}) : {};

  // scratch/cwd is the empty working directory; the codex output file lives beside it.
  const scratch = await mkdtemp(path.join(tmpdir(), 'cli-openai-bridge-'));
  try {
    const cwd = path.join(scratch, 'cwd');
    await mkdir(cwd);
    const outFile = path.join(scratch, 'last-message.txt');
    const result = await run({
      bin, args: spec.args(cliModel, outFile, options), input: prompt, cwd, timeoutMs,
      ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
      signal, provider,
      ...(childEnv ? { env: childEnv } : {}),
    });
    // Rate limit events count whatever happened to the run: a gated run that reported
    // overage use and then timed out, was stopped or overflowed must still trip the gate.
    if (provider === 'claude' && options.stream) reportRateLimits(result.stdout, options.onRateLimit);
    if (result.spawnError || result.timedOut || result.aborted || result.overflow) throw failure(provider, result);
    return await spec.parse(result, outFile, cliModel, options);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
