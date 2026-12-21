import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, mergeBeta, upstreamHeaders } from '../src/server.js';
import { keychainService, parseCredentials } from '../src/credentials.js';

const listen = (server) => new Promise((r) => server.listen(0, 'localhost', () => r(server.address().port)));

test('keychain service name follows Claude Code', () => {
  assert.equal(keychainService('/h/.claude', '/h'), 'Claude Code-credentials');
  assert.match(keychainService('/h/.claude-work', '/h'), /^Claude Code-credentials-[0-9a-f]{8}$/);
});

test('parseCredentials accepts the stored shape only', () => {
  assert.deepEqual(parseCredentials('{"claudeAiOauth":{"accessToken":"t","expiresAt":5}}'), { accessToken: 't', expiresAt: 5 });
  assert.equal(parseCredentials('{}'), null);
  assert.equal(parseCredentials('nope'), null);
});

test('oauth beta flag is merged once', () => {
  assert.equal(mergeBeta(undefined), 'oauth-2025-04-20');
  assert.equal(mergeBeta('a, oauth-2025-04-20'), 'a,oauth-2025-04-20');
});

test('client credentials are replaced by the profile token', () => {
  const h = upstreamHeaders({ authorization: 'Bearer client', 'x-api-key': 'k', 'anthropic-beta': 'x', host: 'h' }, 'profile-token');
  assert.equal(h.authorization, 'Bearer profile-token');
  assert.equal(h['x-api-key'], undefined);
  assert.equal(h.host, undefined);
  assert.equal(h['anthropic-beta'], 'x,oauth-2025-04-20');
});

async function fixture({ gate = true, creds = { accessToken: 'tok-primary', expiresAt: null } } = {}) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, key: req.headers['x-api-key'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const upPort = await listen(upstream);
  const server = createServer({
    profiles: new Map([['primary', { name: 'primary', configDir: '/a' }], ['secondary', { name: 'secondary', configDir: '/b' }]]),
    upstream: `http://localhost:${upPort}`,
    gateStatusUrl: 'x',
    fetchGate: async () => ({ profiles: [{ name: 'primary', open: true }, { name: 'secondary', open: gate }] }),
    load: async (dir) => (dir === '/a' ? creds : { accessToken: 'tok-secondary', expiresAt: null }),
    refresh: async () => {},
    log: () => {},
  });
  const port = await listen(server);
  return { seen, port, close: () => { server.close(); upstream.close(); } };
}

const post = (port, path, headers = {}) => fetch(`http://localhost:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

test('forwards with the right account token and drops client auth', async () => {
  const f = await fixture();
  try {
    assert.equal((await post(f.port, '/primary/v1/messages?beta=true', { authorization: 'Bearer client', 'x-api-key': 'z' })).status, 200);
    assert.equal((await post(f.port, '/secondary/v1/messages')).status, 200);
    assert.deepEqual(f.seen.map((s) => [s.url, s.auth, s.key]), [['/v1/messages?beta=true', 'Bearer tok-primary', undefined], ['/v1/messages', 'Bearer tok-secondary', undefined]]);
  } finally { f.close(); }
});

test('gated profile answers 503 without calling upstream', async () => {
  const f = await fixture({ gate: false });
  try {
    assert.equal((await post(f.port, '/secondary/v1/messages')).status, 503);
    assert.equal(f.seen.length, 0);
  } finally { f.close(); }
});

test('missing credentials answer 503; unknown profile 404; status has no tokens', async () => {
  const f = await fixture({ creds: null });
  try {
    assert.equal((await post(f.port, '/primary/v1/messages')).status, 503);
    assert.equal((await post(f.port, '/nobody/v1/messages')).status, 404);
    const text = await (await fetch(`http://localhost:${f.port}/status`)).text();
    assert.ok(!text.includes('tok-'));
    assert.equal(JSON.parse(text).profiles[1].hasToken, true);
  } finally { f.close(); }
});

test('the LaunchAgent template is generic and binds loopback', async () => {
  const { readFileSync } = await import('node:fs');
  const plist = readFileSync(new URL('../../launchd/local.subscription-model-gateway.injector.plist.template', import.meta.url), 'utf8');
  assert.doesNotMatch(plist, /INJECTOR_HOST|ANTHROPIC_UPSTREAM_URL/);
  assert.match(plist, /localhost:18780\/claude\/profiles\/status/);
  assert.doesNotMatch(plist, /\/Users\//);
  assert.match(plist, /__REPO_DIR__\/claude-oauth-injector\/src\/server\.js/);
});
