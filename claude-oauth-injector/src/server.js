// claude-oauth-injector: loopback upstream for agentgateway `provider: anthropic` models.
//
//   agentgateway -> POST http://<host>:PORT/<profile>/v1/messages -> https://api.anthropic.com
//
// <profile> is a name from the same claude-profiles.json the bridge uses. The client's own
// Authorization / x-api-key headers are dropped and replaced with that profile's OAuth token,
// so clients need no Claude login and the gateway decides which account serves a request.
// Only the read-only usage check goes to the bridge. Prompts go directly to Anthropic.
//
// A profile answers 503 (which agentgateway evicts and fails over) when its credentials are
// missing or the bridge's usage gate (/claude/profiles/status) is closed. Upstream 429/5xx pass
// through unchanged for the same reason.

import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { parseProfiles, pollUsage } from '../../cli-openai-bridge/src/profiles.js';
import os from 'node:os';
import path from 'node:path';
import { loadCredentials } from './credentials.js';

export const OAUTH_BETA = 'oauth-2025-04-20';
const REFRESH_SKEW_MS = 120_000;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'te', 'trailer', 'host', 'content-length', 'authorization', 'x-api-key', 'cookie', 'x-forwarded-authorization', 'x-goog-api-key']);

export function loadProfiles(file, home = os.homedir()) {
  try {
    const profiles = parseProfiles(JSON.parse(readFileSync(file, 'utf8')), home);
    return new Map(profiles.map(profile => [profile.name, profile]));
  } catch {
    throw new Error('Cannot load Claude profile configuration');
  }
}

export function mergeBeta(existing) {
  const parts = String(existing ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.includes(OAUTH_BETA)) parts.push(OAUTH_BETA);
  return parts.join(',');
}

export function upstreamHeaders(incoming, token) {
  const out = {};
  for (const [k, v] of Object.entries(incoming)) if (!HOP_BY_HOP.has(k.toLowerCase())) out[k.toLowerCase()] = v;
  out.authorization = `Bearer ${token}`;
  out['anthropic-beta'] = mergeBeta(out['anthropic-beta']);
  out['anthropic-version'] ??= '2023-06-01';
  return out;
}

/** Ask the CLI for a zero-token usage reading, which makes it refresh a stale access token. */
export function refreshViaCli({ bin, configDir, timeoutMs = 30_000 }) {
  const { PATH, HOME, TMPDIR } = process.env;
  const env = { PATH, HOME, TMPDIR };
  if (path.resolve(configDir) !== path.join(os.homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = configDir;
  return pollUsage({ bin, env, timeoutMs });
}

export function createServer({
  profiles, upstream = 'https://api.anthropic.com', gateStatusUrl = 'http://localhost:18780/claude/profiles/status', claudeBin = 'claude',
  now = Date.now, load = loadCredentials, refresh = refreshViaCli, log = (line) => console.log(line), fetchGate = null, requestUpstream,
}) {
  const target = new URL(upstream);
  const client = target.protocol === 'https:' ? https : http;
  const cache = new Map();
  const refreshing = new Map();

  function renew(profile) {
    if (!refreshing.has(profile.name)) {
      cache.delete(profile.name);
      const job = Promise.resolve().then(() => refresh({ bin: claudeBin, configDir: profile.configDir }))
        .finally(() => refreshing.delete(profile.name));
      refreshing.set(profile.name, job);
    }
    return refreshing.get(profile.name);
  }

  async function token(profile, force = false) {
    const hit = cache.get(profile.name);
    if (!force && hit && now() - hit.at < 30_000 && (!hit.expiresAt || hit.expiresAt - now() > REFRESH_SKEW_MS)) return hit;
    if (force) await renew(profile);
    let creds = await load(profile.configDir);
    if (!force && creds?.expiresAt != null && creds.expiresAt - now() <= REFRESH_SKEW_MS) {
      await renew(profile);
      creds = await load(profile.configDir);
    }
    if (!creds || (creds.expiresAt != null && creds.expiresAt <= now())) return null;
    const entry = { ...creds, at: now() };
    cache.set(profile.name, entry);
    return entry;
  }

  async function gateOpen(profile) {
    // The bridge caches usage polls and checks freshness on every status request.
    // Never reuse a positive verdict across requests after a cap or overage trip.
    if (!gateStatusUrl) return !profile.gated;
    try {
      const data = fetchGate ? await fetchGate(gateStatusUrl) :
        await fetch(gateStatusUrl, { signal: AbortSignal.timeout(2000), redirect: 'error' })
          .then(response => response.ok ? response.json() : null);
      const row = data?.profiles?.find(entry => entry.name === profile.name);
      if (!row) return !profile.gated;
      if (profile.gated && (!row.gated || row.maxUsagePct !== profile.maxUsagePct ||
          row.overage?.blocked !== profile.blockOverage)) return false;
      return row.open === true;
    } catch {
      return !profile.gated;
    }
  }

  const reply = (res, status, type, message, code) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type, message, code } }));
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && url.pathname === '/status') {
        const out = [];
        for (const profile of profiles.values()) {
          const creds = await load(profile.configDir);
          out.push({ name: profile.name, hasToken: Boolean(creds), expiresInSec: creds?.expiresAt ? Math.round((creds.expiresAt - now()) / 1000) : null });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ profiles: out }));
      }
      // The provider may resolve "messages" relative to a base URL ending in /v1.
      const match = req.method === 'POST' && /^\/([^/]+)(?:\/v1)?(\/messages(?:\/count_tokens)?)$/.exec(url.pathname);
      const profile = match && profiles.get(match[1]);
      if (!profile) {
        return reply(res, 404, 'not_found_error', 'unknown profile or path', 'not_found');
      }
      if (!(await gateOpen(profile))) return reply(res, 503, 'api_error', `profile ${profile.name} is gated`, 'claude_profile_gated');
      const upstreamPath = `/v1${match[2]}`;
      const body = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) return reply(res, 413, 'request_too_large', 'request too large', 'body_limit');
        body.push(chunk);
      }
      const payload = Buffer.concat(body);
      const send = (creds) => new Promise((resolve, reject) => {
        const headers = upstreamHeaders(req.headers, creds.accessToken);
        headers['content-length'] = payload.length;
        const up = (requestUpstream ?? client.request)({
          hostname: target.hostname, port: target.port || undefined, method: 'POST',
          path: `${upstreamPath}${url.search}`, headers,
        }, resolve);
        up.on('error', reject);
        up.end(payload);
      });
      let creds = await token(profile);
      if (!creds) return reply(res, 503, 'api_error', `profile ${profile.name} has no credentials`, 'claude_profile_unavailable');
      let upstreamRes = await send(creds);
      if (upstreamRes.statusCode === 401) {
        upstreamRes.resume();
        creds = await token(profile, true);
        if (!creds) return reply(res, 503, 'api_error', `profile ${profile.name} credentials rejected`, 'claude_profile_unavailable');
        upstreamRes = await send(creds);
      }
      log(`profile=${profile.name} path=${upstreamPath} status=${upstreamRes.statusCode}`);
      if (upstreamRes.statusCode === 401) {
        cache.delete(profile.name);
        upstreamRes.resume();
        return reply(res, 503, 'api_error', 'profile unavailable', 'claude_profile_unavailable');
      }
      const headers = { ...upstreamRes.headers };
      delete headers.connection;
      delete headers['set-cookie'];
      headers['x-gateway-claude-profile'] = profile.name;
      upstreamRes.on('error', () => res.destroy());
      res.writeHead(upstreamRes.statusCode, headers);
      upstreamRes.pipe(res);
      res.on('close', () => upstreamRes.destroy());
    } catch (err) {
      if (!res.headersSent) reply(res, 503, 'api_error', `upstream error: ${err.code ?? err.name}`, 'upstream_unreachable');
      else res.destroy();
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const file = env.CLAUDE_PROFILES_FILE ?? path.join(os.homedir(), '.config', 'agentgateway', 'claude-profiles.json');
  const server = createServer({
    profiles: loadProfiles(file),
    gateStatusUrl: env.INJECTOR_GATE_STATUS_URL,
    claudeBin: env.CLAUDE_BIN ?? 'claude',
  });
  const { address: host } = await lookup('localhost', { family: 4 });
  if (!host.startsWith('127.')) throw new Error('Expected a loopback address');
  const port = Number.parseInt(env.INJECTOR_PORT ?? '18782', 10);
  server.listen(port, host, () => console.log(`claude-oauth-injector listening on loopback port ${port}`));
}
