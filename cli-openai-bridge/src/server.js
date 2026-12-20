#!/usr/bin/env node
// cli-openai-bridge: OpenAI-compatible HTTP front for local CLIs.

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Caps } from './caps.js';
import { complete, terminateActive } from './cli.js';
import { HttpError, badRequest, notFound, rateLimited, unavailable } from './errors.js';
import { Limiter, QueueFullError } from './limiter.js';
import { MODELS, PROVIDERS, listModels, resolveModel } from './models.js';
import { Profiles } from './profiles.js';
import { buildPrompt } from './prompt.js';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const OWNER = 'cli-openai-bridge';
const HEAVY_PROVIDERS = new Set(['claude', 'codex']);

function intEnv(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Like intEnv, but zero is a valid value. */
function nonNegativeIntEnv(value, fallback) {
  const parsed = /^\s*\d+\s*$/.test(value ?? '') ? Number.parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** BRIDGE_PORT: unset or empty gives the fallback, 0 asks for an ephemeral port. Throws on anything else that is not a port. */
export function portEnv(value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error(`Invalid BRIDGE_PORT "${value}"`);
  return Number(value);
}

export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Request body is too large', 'invalid_request_error', 'request_too_large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * Build the bridge. Options:
 *   env    environment to read settings from (default process.env)
 *   run    low-level CLI runner, see runCli in cli.js (inject a fake in tests)
 *   log    function receiving one line per request (default console.log)
 *   now    clock used for caps and the Claude usage gate (default Date.now)
 *   poll   Claude usage poller, see pollUsage in profiles.js (inject a fake in tests)
 */
export function createApp({ env = process.env, run, log = console.log, now = Date.now, poll } = {}) {
  // Per-request deadlines. The browser CLIs (gemini-web, grok-web) keep a fixed 120 s
  // timeout, above their own 100 s reply timeout. claude and codex use an activity-resetting
  // idle timeout (BRIDGE_IDLE_TIMEOUT_MS, default 180 s: reset on every stdout/stderr chunk)
  // paired with a hard cap (BRIDGE_MAX_TIMEOUT_MS / BRIDGE_HEAVY_TIMEOUT_MS, default 840 s,
  // safely below agentgateway's 900 s requestTimeout). Setting BRIDGE_TIMEOUT_MS overrides
  // the hard cap for every provider (and disables the separate idle timeout unless
  // BRIDGE_IDLE_TIMEOUT_MS is also set).
  const timeoutMs = intEnv(env.BRIDGE_TIMEOUT_MS, 120_000);
  const heavyMaxTimeoutMs = intEnv(
    env.BRIDGE_TIMEOUT_MS,
    intEnv(env.BRIDGE_MAX_TIMEOUT_MS, intEnv(env.BRIDGE_HEAVY_TIMEOUT_MS, 840_000)),
  );
  const hasPositiveInt = (raw) => {
    const n = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(n) && n > 0;
  };
  const heavyIdleTimeoutMs = hasPositiveInt(env.BRIDGE_IDLE_TIMEOUT_MS)
    ? intEnv(env.BRIDGE_IDLE_TIMEOUT_MS, 180_000)
    : (hasPositiveInt(env.BRIDGE_TIMEOUT_MS) ? null : 180_000);
  const timeoutFor = (model) => (HEAVY_PROVIDERS.has(MODELS[model].provider) ? heavyMaxTimeoutMs : timeoutMs);
  const idleTimeoutFor = (model) => (HEAVY_PROVIDERS.has(MODELS[model].provider) ? heavyIdleTimeoutMs : null);
  const caps = new Caps(env.BRIDGE_CAPS, {
    now,
    stateFile: env.BRIDGE_CAPS_STATE || path.join(env.HOME || homedir(), '.cli-openai-bridge', 'caps.json'),
  });
  // Each limiter has its own waiting queue of at most BRIDGE_MAX_QUEUE requests.
  // 0 means no waiting at all: a request that cannot start at once gets 503 bridge_busy.
  const maxQueue = nonNegativeIntEnv(env.BRIDGE_MAX_QUEUE, 32);
  const limiters = {
    gemini: new Limiter(1, maxQueue), // one browser profile: strictly one at a time
    grok: new Limiter(1, maxQueue), // the same for grok-web's profile
    shared: new Limiter(intEnv(env.BRIDGE_MAX_CONCURRENT, 4), maxQueue),
  };
  const capExceeded = (model) => rateLimited(`Local cap for model "${model}" has been reached`, 'local_cap_exceeded');
  const created = Math.floor(Date.now() / 1000);
  // Claude account profiles and their usage gates (see profiles.js).
  const profiles = new Profiles({ env, now, log, ...(poll ? { poll } : {}) });

  function modelList(provider) {
    return {
      object: 'list',
      data: listModels(provider).map((id) => ({ id, object: 'model', created, owned_by: OWNER })),
    };
  }

  async function chat(req, res, provider, ctx, profileName) {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw badRequest('Request body is not valid JSON', 'invalid_json');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw badRequest('Request body must be a JSON object');
    }
    if (typeof body.model === 'string') ctx.model = body.model;
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw badRequest('"messages" must be a non-empty array', 'invalid_messages');
    }

    const model = resolveModel(body.model, provider);
    const requested = typeof body.model === 'string' && body.model.trim() !== '' ? body.model : model;
    ctx.model = requested === model ? model : `${requested}->${model}`;
    const prompt = buildPrompt(body.messages);

    // Every Claude model runs under a profile: the named one, or the first for /claude/v1
    // and /v1. The gate is checked here (waiting for a first usage reading if there is
    // none yet) and again just before the CLI starts.
    // Registered before any wait (the first usage poll, the queue), so a client that
    // disconnects during one never gets a CLI run.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const clientClosed = () => new HttpError(503, 'Client disconnected before the request ran', 'server_error', 'client_closed');

    let profile = null;
    if (MODELS[model].provider === 'claude') {
      profile = profiles.resolve(profileName);
      await profiles.admit(profile);
      if (abort.signal.aborted) throw clientClosed();
    }
    // CLI options of the profile as it is defined when the run starts.
    const cliOptionsFor = (current) => ({
      childEnv: profiles.childEnv(current),
      // Gated profiles use stream-json so that rate_limit_event lines can be seen.
      claude: current.gated ? { stream: true, onRateLimit: (info) => profiles.onRateLimit(current, info) } : {},
    });

    // Early answer only: the cap slot itself is taken just before the CLI is dispatched.
    if (!caps.available(model)) throw capExceeded(model);
    const limiter = limiters[MODELS[model].provider] ?? limiters.shared;
    // The deadline started when the request arrived, so time spent in the queue counts.
    const deadline = ctx.arrived + timeoutFor(model);
    let result;
    try {
      result = await limiter.run(() => {
        // Out of the queue: a request that was dropped while waiting never gets here.
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw unavailable('The request waited in the bridge queue for too long, try again later', 'bridge_busy');
        }
        if (abort.signal.aborted) throw clientClosed();
        // The gate again, against the profile's current definition, which the run then uses.
        const cliOptions = profile ? cliOptionsFor(profiles.check(profile)) : {};
        if (!caps.tryAcquire(model)) throw capExceeded(model);
        const idle = idleTimeoutFor(model);
        const idleTimeoutMs = idle && idle < remaining ? idle : null;
        return complete({ model, prompt, env, timeoutMs: remaining, idleTimeoutMs, signal: abort.signal, run, ...cliOptions });
      }, abort.signal);
    } catch (error) {
      if (error instanceof QueueFullError) {
        throw unavailable('The bridge queue is full, try again later', 'bridge_busy');
      }
      if (abort.signal.aborted && !(error instanceof HttpError)) throw clientClosed();
      throw error;
    }

    const id = `chatcmpl-${randomBytes(12).toString('hex')}`;
    const stamp = Math.floor(Date.now() / 1000);
    if (body.stream === true) {
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created: stamp,
          model: requested,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(chunk({ role: 'assistant', content: result.text }, null));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
      return;
    }
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created: stamp,
      model: requested,
      choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
      usage: result.usage,
    });
  }

  async function route(req, res, ctx) {
    let pathname = ctx.path;
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');

    if (pathname === '/healthz') {
      if (req.method !== 'GET') throw methodNotAllowed();
      return sendJson(res, 200, { status: 'ok', models: listModels() });
    }

    if (pathname === '/claude/profiles/status') {
      if (req.method !== 'GET') throw methodNotAllowed();
      const status = profiles.status();
      if (!status) throw unavailable('The Claude profiles file is invalid; see the bridge log', 'claude_profiles_invalid');
      return sendJson(res, 200, { profiles: status });
    }

    // /claude/<profile>/v1/...: a named Claude profile.
    const named = /^\/claude\/([^/]+)\/v1\/(models|chat\/completions)$/.exec(pathname);
    const match = named ? [named[0], 'claude', named[2]] : /^(?:\/([^/]+))?\/v1\/(models|chat\/completions)$/.exec(pathname);
    if (!match || (match[1] !== undefined && !PROVIDERS.includes(match[1]))) {
      throw notFound(`Unknown path: ${req.method} ${pathname}`, 'not_found');
    }
    const [, provider, endpoint] = match;
    const profileName = named ? named[1] : undefined;
    if (endpoint === 'models') {
      if (req.method !== 'GET') throw methodNotAllowed();
      // Unknown profile or invalid profiles file: 503, as for chat.
      if (provider === 'claude') profiles.resolve(profileName);
      return sendJson(res, 200, modelList(provider));
    }
    if (req.method !== 'POST') throw methodNotAllowed();
    // Settle the profile before reading the body, so an unknown one fails fast.
    if (provider === 'claude') profiles.resolve(profileName);
    return chat(req, res, provider, ctx, profileName);
  }

  const methodNotAllowed = () =>
    new HttpError(405, 'Method not allowed', 'invalid_request_error', 'method_not_allowed');

  async function handler(req, res) {
    const started = Date.now();
    const ctx = { path: '/', model: '-', arrived: started };
    try {
      ctx.path = new URL(req.url, 'http://localhost').pathname;
    } catch {
      ctx.path = '/';
    }
    try {
      await route(req, res, ctx);
    } catch (error) {
      const httpError =
        error instanceof HttpError ? error : new HttpError(500, 'Internal bridge error', 'server_error', 'internal_error');
      if (!res.headersSent) sendJson(res, httpError.status, httpError.toJSON());
      else res.end();
      ctx.status = httpError.status;
    }
    // One line per request: time, path, model, status, durationMs. Nothing else is logged.
    const model = String(ctx.model).replace(/[^\w.*>-]/g, '?').slice(0, 80);
    log(
      `${new Date().toISOString()} ${req.method} ${ctx.path} model=${model} status=${ctx.status ?? res.statusCode} durationMs=${Date.now() - started}`,
    );
  }

  const server = http.createServer(handler);
  server.on('close', () => profiles.stop());
  // agentgateway keeps connections to the bridge pooled. Node's default keep-alive
  // timeout of 5 s could close one just as it is reused, which the gateway would see
  // as a failed attempt. headersTimeout has to stay above keepAliveTimeout.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  return { handler, server, profiles };
}

export function start(env = process.env) {
  const host = env.BRIDGE_HOST || '127.0.0.1';
  const port = portEnv(env.BRIDGE_PORT, 18780);
  if (!isLoopback(host) && env.BRIDGE_ALLOW_NONLOOPBACK !== '1') {
    throw new Error(`Refusing to bind non-loopback host "${host}". Set BRIDGE_ALLOW_NONLOOPBACK=1 to allow it.`);
  }
  const { server } = createApp({ env });
  server.listen(port, host, () => {
    // The bound port, which differs from the requested one for BRIDGE_PORT=0.
    console.log(`cli-openai-bridge listening on http://${host}:${server.address().port}`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = start();
    server.on('error', (error) => {
      console.error(`cli-openai-bridge failed to start: ${error.message}`);
      process.exit(1);
    });
    // Shutdown: stop accepting, stop the running CLIs (whole process groups), exit.
    let stopping = false;
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, async () => {
        if (stopping) return;
        stopping = true;
        server.close();
        await terminateActive();
        process.exit(0);
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
