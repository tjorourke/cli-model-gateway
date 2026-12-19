// Spawning the CLIs (no shell, prompt on stdin) and turning their output into text.

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rateLimited, unavailable } from './errors.js';
import { MODELS } from './models.js';

const RATE_LIMIT_RE = /rate[\s_-]?limit|quota|usage limit|limit reached|resource[\s_-]?exhausted|too many requests/i;
const AUTH_RE = /not signed in|not logged in|sign in|log ?in|unauthori[sz]ed|authenticat|invalid api key|\b401\b|\b403\b/i;
const KILL_GRACE_MS = 2000;

/**
 * Run a binary without a shell, writing `input` to stdin.
 * Resolves (never rejects) with { code, signal, stdout, stderr, timedOut, aborted, spawnError }.
 */
export function runCli({ bin, args, input, cwd, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: error });
      return;
    }

    const out = [];
    const err = [];
    let timedOut = false;
    let aborted = false;
    let spawnError = null;
    let killTimer = null;

    const kill = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.stdin.on('error', () => {}); // EPIPE if the child exits before reading stdin
    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        code,
        signal: sig,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        aborted,
        spawnError,
      });
    });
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
 * only used for classification and is never echoed back or logged.
 */
function failure(provider, result, detail = '') {
  const name = { gemini: 'gemini-web', claude: 'claude', codex: 'codex' }[provider];
  const text = `${result.stderr}\n${result.stdout}\n${detail}`;

  if (result.spawnError) {
    if (result.spawnError.code === 'ENOENT') {
      return unavailable(`${name} CLI binary was not found`, 'cli_not_found');
    }
    return unavailable(`${name} CLI could not be started`, 'cli_spawn_failed');
  }
  if (result.timedOut) return unavailable(`${name} CLI timed out and was stopped`, 'cli_timeout');
  if (result.aborted) return unavailable(`${name} CLI was stopped because the client disconnected`, 'client_closed');
  if (RATE_LIMIT_RE.test(text)) {
    return rateLimited(`${name} CLI reported a rate limit or usage limit`, 'rate_limit_exceeded');
  }
  if (provider === 'gemini' && result.code === 3) {
    return unavailable('gemini-web is not signed in', 'cli_not_signed_in');
  }
  if (provider === 'gemini' && result.code === 4) {
    return unavailable('gemini-web timed out', 'cli_timeout');
  }
  if (AUTH_RE.test(text)) return unavailable(`${name} CLI is not signed in`, 'cli_not_signed_in');
  if (result.code === 0) return unavailable(`${name} CLI returned output that could not be read`, 'cli_bad_output');
  return unavailable(`${name} CLI failed`, 'cli_error');
}

const PROVIDERS = {
  gemini: {
    binEnv: 'GEMINI_WEB_BIN',
    defaultBin: 'gemini-web',
    args: (cliModel) => ['--model', cliModel, '--json'],
    async parse(result) {
      if (result.code !== 0) throw failure('gemini', result);
      const json = parseJson(result.stdout);
      if (!json || typeof json.response !== 'string') throw failure('gemini', result);
      return { text: json.response, usage: mapUsage(json.usage) };
    },
  },
  claude: {
    binEnv: 'CLAUDE_BIN',
    defaultBin: 'claude',
    // --tools "" and --no-session-persistence are both confirmed in `claude --help`.
    args: (cliModel) => ['-p', '--model', cliModel, '--output-format', 'json', '--tools', '', '--no-session-persistence'],
    async parse(result) {
      let json = parseJson(result.stdout);
      if (Array.isArray(json)) json = json.findLast((item) => item && item.type === 'result');
      const resultText = json && typeof json.result === 'string' ? json.result : '';
      if (result.code !== 0 || !json || json.is_error === true) throw failure('claude', result, resultText);
      if (typeof json.result !== 'string') throw failure('claude', result);
      return { text: json.result, usage: mapUsage(json.usage) };
    },
  },
  codex: {
    binEnv: 'CODEX_BIN',
    defaultBin: 'codex',
    args: (cliModel, outFile) => [
      'exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-m', cliModel, '-o', outFile, '-',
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

/**
 * Run `prompt` through the CLI for `model`. Returns { text, usage } or throws HttpError.
 * `run` is the injectable low-level runner (defaults to a real spawn).
 */
export async function complete({ model, prompt, env, timeoutMs, signal, run = runCli }) {
  const { provider, cliModel } = MODELS[model];
  const spec = PROVIDERS[provider];
  const bin = env[spec.binEnv] || spec.defaultBin;

  // scratch/cwd is the empty working directory; the codex output file lives beside it.
  const scratch = await mkdtemp(path.join(tmpdir(), 'cli-openai-bridge-'));
  try {
    const cwd = path.join(scratch, 'cwd');
    await mkdir(cwd);
    const outFile = path.join(scratch, 'last-message.txt');
    const result = await run({ bin, args: spec.args(cliModel, outFile), input: prompt, cwd, timeoutMs, signal, provider });
    if (result.spawnError || result.timedOut || result.aborted) throw failure(provider, result);
    return await spec.parse(result, outFile);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
