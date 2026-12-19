#!/usr/bin/env node
// cli-openai-bridge: OpenAI-compatible HTTP front for local CLIs.

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Caps } from './caps.js';
import { complete } from './cli.js';
import { HttpError, badRequest, notFound, rateLimited } from './errors.js';
import { Limiter } from './limiter.js';
import { MODELS, PROVIDERS, listModels, resolveModel } from './models.js';
import { buildPrompt } from './prompt.js';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const OWNER = 'cli-openai-bridge';

function intEnv(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
 *   now    clock used for caps (default Date.now)
 */
export function createApp({ env = process.env, run, log = console.log, now = Date.now } = {}) {
  const timeoutMs = intEnv(env.BRIDGE_TIMEOUT_MS, 300_000);
  const caps = new Caps(env.BRIDGE_CAPS, now);
  const limiters = {
    gemini: new Limiter(1), // one browser profile: strictly one at a time
    shared: new Limiter(intEnv(env.BRIDGE_MAX_CONCURRENT, 4)),
  };
  const created = Math.floor(Date.now() / 1000);

  function modelList(provider) {
    return {
      object: 'list',
      data: listModels(provider).map((id) => ({ id, object: 'model', created, owned_by: OWNER })),
    };
  }

  async function chat(req, res, provider, ctx) {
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

    if (!caps.tryAcquire(model)) {
      throw rateLimited(`Local cap for model "${model}" has been reached`, 'local_cap_exceeded');
    }

    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const limiter = MODELS[model].provider === 'gemini' ? limiters.gemini : limiters.shared;
    let result;
    try {
      result = await limiter.run(
        () => complete({ model, prompt, env, timeoutMs, signal: abort.signal, run }),
        abort.signal,
      );
    } catch (error) {
      if (abort.signal.aborted && !(error instanceof HttpError)) {
        throw new HttpError(503, 'Client disconnected before the request ran', 'server_error', 'client_closed');
      }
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

    const match = /^(?:\/([^/]+))?\/v1\/(models|chat\/completions)$/.exec(pathname);
    if (!match || (match[1] !== undefined && !PROVIDERS.includes(match[1]))) {
      throw notFound(`Unknown path: ${req.method} ${pathname}`, 'not_found');
    }
    const [, provider, endpoint] = match;
    if (endpoint === 'models') {
      if (req.method !== 'GET') throw methodNotAllowed();
      return sendJson(res, 200, modelList(provider));
    }
    if (req.method !== 'POST') throw methodNotAllowed();
    return chat(req, res, provider, ctx);
  }

  const methodNotAllowed = () =>
    new HttpError(405, 'Method not allowed', 'invalid_request_error', 'method_not_allowed');

  async function handler(req, res) {
    const started = Date.now();
    const ctx = { path: '/', model: '-' };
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

  return { handler, server: http.createServer(handler) };
}

export function start(env = process.env) {
  const host = env.BRIDGE_HOST || '127.0.0.1';
  const port = intEnv(env.BRIDGE_PORT, 18780);
  if (!isLoopback(host) && env.BRIDGE_ALLOW_NONLOOPBACK !== '1') {
    throw new Error(`Refusing to bind non-loopback host "${host}". Set BRIDGE_ALLOW_NONLOOPBACK=1 to allow it.`);
  }
  const { server } = createApp({ env });
  server.listen(port, host, () => {
    console.log(`cli-openai-bridge listening on http://${host}:${port}`);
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
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
