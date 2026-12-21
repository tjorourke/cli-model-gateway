import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { createServer } from '../src/server.js';

const profile = { name: 'secondary', configDir: '/example', gated: true, maxUsagePct: 90, blockOverage: true };
const allowed = { name: 'secondary', gated: true, maxUsagePct: 90, overage: { blocked: true }, open: true };

function fixture({ statuses = [200], verdict = allowed, ...overrides } = {}) {
  const sent = [];
  let refreshes = 0;
  const server = createServer({
    profiles: new Map([[profile.name, profile]]),
    fetchGate: async () => ({ profiles: [verdict] }),
    load: async () => ({ accessToken: 'fixture' }),
    refresh: async () => { refreshes++; },
    log: () => {},
    requestUpstream(options, respond) {
      sent.push({ path: options.path, hostname: options.hostname, cookie: 'cookie' in options.headers });
      return new Writable({
        write(chunk, encoding, done) { done(); },
        final(done) {
          const body = Readable.from(['data: start\n\n', 'data: stop\n\n']);
          respond(Object.assign(body, { statusCode: statuses.shift(), headers: { 'content-type': 'text/event-stream' } }));
          done();
        },
      });
    },
    ...overrides,
  });
  async function call(path) {
    const req = Object.assign(Readable.from([Buffer.from('{}')]), {
      method: 'POST', url: path, headers: { cookie: 'private' },
    });
    const res = new PassThrough();
    res.writeHead = (status, headers) => Object.assign(res, { status, headers });
    let body = '';
    res.on('data', chunk => { body += chunk; });
    const finished = once(res, 'end');
    server.emit('request', req, res);
    await finished;
    return { status: res.status, headers: res.headers, body };
  }
  return { call, sent, refreshes: () => refreshes };
}

test('normalizes provider paths, preserves the query and streams the selected profile', async () => {
  for (const prefix of ['/secondary', '/secondary/v1']) {
    for (const endpoint of ['/messages?beta=true', '/messages/count_tokens']) {
      const f = fixture();
      const result = await f.call(prefix + endpoint);
      assert.equal(result.status, 200);
      assert.equal(result.headers['x-gateway-claude-profile'], 'secondary');
      assert.deepEqual(f.sent, [{ path: '/v1' + endpoint, hostname: 'api.anthropic.com', cookie: false }]);
      assert.equal(result.body, 'data: start\n\ndata: stop\n\n');
    }
  }
});

test('capped account fails closed for missing, inconsistent, closed or unreachable gate', async () => {
  for (const opts of [
    { verdict: null }, { verdict: { ...allowed, open: false } }, { verdict: { ...allowed, maxUsagePct: 100 } },
    { fetchGate: async () => { throw new Error(); } }, { gateStatusUrl: null },
  ]) {
    const f = fixture(opts);
    assert.equal((await f.call('/secondary/messages')).status, 503);
    assert.equal(f.sent.length, 0);
  }
});

test('a cap trip takes effect on the next request', async () => {
  const current = { ...allowed };
  const f = fixture({ verdict: current });
  assert.equal((await f.call('/secondary/messages')).status, 200);
  current.open = false;
  assert.equal((await f.call('/secondary/messages')).status, 503);
  assert.equal(f.sent.length, 1);
});

test('one refresh on rejection, then success or a retryable profile failure', async () => {
  for (const [upstream, expected] of [[200, 200], [401, 503], [429, 429]]) {
    const f = fixture({ statuses: [401, upstream] });
    assert.equal((await f.call('/secondary/messages')).status, expected);
    assert.equal(f.refreshes(), 1);
    assert.equal(f.sent.length, 2);
  }
});

test('expired credentials never reach upstream when refresh fails', async () => {
  const f = fixture({ load: async () => ({ accessToken: 'fixture', expiresAt: 1 }) });
  assert.equal((await f.call('/secondary/messages')).status, 503);
  assert.equal(f.refreshes(), 1);
  assert.equal(f.sent.length, 0);
});
