import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Caps, parseCaps } from '../src/caps.js';
import { resolveModel } from '../src/models.js';
import { buildPrompt } from '../src/prompt.js';
import { createApp, isLoopback, start } from '../src/server.js';

// Every CLI binary points at the fake, so no real CLI is ever called.
const FAKE = fileURLToPath(new URL('../fixtures/fake-cli.js', import.meta.url));
const FAKE_ENV = { GEMINI_WEB_BIN: FAKE, CLAUDE_BIN: FAKE, CODEX_BIN: FAKE };
const ALL_MODELS = [
  'gemini-carbon', 'gemini-neon', 'gemini-hydrogen',
  'claude-opus', 'claude-sonnet', 'claude-fable',
  'codex-astra',
];

async function launch(env = {}, options = {}) {
  const logs = [];
  const { server } = createApp({ env: { ...FAKE_ENV, ...env }, log: (line) => logs.push(line), ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    logs,
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
    get: (path) => fetch(base + path),
    post: (path, body) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
  };
}

const chatBody = (model, content = 'Hello', extra = {}) => ({
  ...(model === undefined ? {} : { model }),
  messages: [{ role: 'user', content }],
  ...extra,
});

/** POST a chat completion and return { status, json, info } where info is the fake's report. */
async function chat(app, path, body) {
  const res = await app.post(path, body);
  const json = await res.json();
  let info;
  if (res.status === 200) info = JSON.parse(json.choices[0].message.content);
  return { status: res.status, json, info };
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(typeof result.json.error.message, 'string');
  assert.equal(typeof result.json.error.type, 'string');
  if (code) assert.equal(result.json.error.code, code);
}

describe('bridge', () => {
  let app;
  before(async () => {
    app = await launch();
  });
  after(() => app.close());

  test('GET /healthz', async () => {
    const res = await app.get('/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', models: ALL_MODELS });
  });

  test('GET /v1/models lists all models', async () => {
    const res = await app.get('/v1/models');
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'list');
    assert.deepEqual(json.data.map((m) => m.id), ALL_MODELS);
    for (const model of json.data) {
      assert.equal(model.object, 'model');
      assert.equal(model.owned_by, 'cli-openai-bridge');
      assert.ok(Number.isInteger(model.created));
    }
  });

  test('GET /<provider>/v1/models lists only that provider', async () => {
    const ids = async (path) => (await (await app.get(path)).json()).data.map((m) => m.id);
    assert.deepEqual(await ids('/gemini/v1/models'), ['gemini-carbon', 'gemini-neon', 'gemini-hydrogen']);
    assert.deepEqual(await ids('/claude/v1/models'), ['claude-opus', 'claude-sonnet', 'claude-fable']);
    assert.deepEqual(await ids('/codex/v1/models'), ['codex-astra']);
  });

  test('gemini chat completion', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('gemini-carbon'));
    assert.equal(status, 200);
    assert.match(json.id, /^chatcmpl-[0-9a-f]+$/);
    assert.equal(json.object, 'chat.completion');
    assert.ok(Number.isInteger(json.created));
    assert.equal(json.model, 'gemini-carbon');
    assert.equal(json.choices.length, 1);
    assert.equal(json.choices[0].index, 0);
    assert.equal(json.choices[0].message.role, 'assistant');
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.deepEqual(json.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    assert.deepEqual(info.args, ['--model', 'carbon', '--json']);
    assert.equal(info.prompt, 'User: Hello');
  });

  test('claude chat completion maps usage and disables tools', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('claude-opus'));
    assert.equal(status, 200);
    assert.equal(json.model, 'claude-opus');
    assert.deepEqual(info.args, [
      '-p', '--model', 'opus', '--output-format', 'json', '--tools', '', '--no-session-persistence',
    ]);
    assert.deepEqual(json.usage, { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 });
  });

  test('codex chat completion reads the -o file and deletes it', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('codex-astra'));
    assert.equal(status, 200);
    assert.equal(json.model, 'codex-astra');
    assert.deepEqual(info.args, [
      'exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-m', 'gpt-6.3-astra', '-o', info.outFile, '-',
    ]);
    assert.ok(info.outFile);
    assert.equal(existsSync(info.outFile), false, 'tmpfile should be deleted');
  });

  test('each CLI runs in an empty temporary directory that is removed afterwards', async () => {
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      const { info } = await chat(app, '/v1/chat/completions', chatBody(model));
      assert.deepEqual(info.cwdEntries, [], `${model} cwd should be empty`);
      assert.notEqual(info.cwd, process.cwd());
      assert.equal(existsSync(info.cwd), false, `${model} cwd should be removed`);
    }
  });

  test('model names are case-insensitive and the requested name is echoed', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('Gemini-HYDROGEN'));
    assert.equal(status, 200);
    assert.equal(json.model, 'Gemini-HYDROGEN');
    assert.deepEqual(info.args, ['--model', 'hydrogen', '--json']);
  });

  test('every model maps to the right CLI model', async () => {
    const expected = {
      'gemini-carbon': 'carbon', 'gemini-neon': 'neon', 'gemini-hydrogen': 'hydrogen',
      'claude-opus': 'opus', 'claude-sonnet': 'sonnet', 'claude-fable': 'fable',
      'codex-astra': 'gpt-6.3-astra',
    };
    await Promise.all(
      Object.entries(expected).map(async ([model, cliModel]) => {
        const { status, info } = await chat(app, '/v1/chat/completions', chatBody(model));
        assert.equal(status, 200);
        const flag = info.provider === 'codex' ? '-m' : '--model';
        assert.equal(info.args[info.args.indexOf(flag) + 1], cliModel);
      }),
    );
  });

  test('tier aliases map to gemini models', async () => {
    for (const [tier, cliModel] of [['high', 'carbon'], ['medium', 'neon'], ['low', 'hydrogen']]) {
      const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody(tier));
      assert.equal(status, 200);
      assert.equal(json.model, tier);
      assert.equal(info.provider, 'gemini');
      assert.deepEqual(info.args, ['--model', cliModel, '--json']);
    }
  });

  test('provider path: missing model or "*" uses the provider default', async () => {
    const cases = [
      ['/gemini/v1/chat/completions', undefined, 'gemini', 'neon'],
      ['/gemini/v1/chat/completions', '*', 'gemini', 'neon'],
      ['/claude/v1/chat/completions', undefined, 'claude', 'sonnet'],
      ['/claude/v1/chat/completions', '*', 'claude', 'sonnet'],
      ['/codex/v1/chat/completions', undefined, 'codex', 'gpt-6.3-astra'],
    ];
    for (const [path, model, provider, cliModel] of cases) {
      const { status, info } = await chat(app, path, chatBody(model));
      assert.equal(status, 200);
      assert.equal(info.provider, provider);
      assert.ok(info.args.includes(cliModel), `${path} ${model} -> ${cliModel}`);
    }
  });

  test('provider path: tier alias uses that provider\'s model for the tier', async () => {
    const cases = [
      ['/gemini/v1/chat/completions', 'high', 'carbon'],
      ['/gemini/v1/chat/completions', 'low', 'hydrogen'],
      ['/claude/v1/chat/completions', 'high', 'opus'],
      ['/claude/v1/chat/completions', 'medium', 'sonnet'],
      ['/codex/v1/chat/completions', 'high', 'gpt-6.3-astra'],
    ];
    for (const [path, tier, cliModel] of cases) {
      const { status, info } = await chat(app, path, chatBody(tier));
      assert.equal(status, 200);
      assert.ok(info.args.includes(cliModel), `${path} ${tier} -> ${cliModel}`);
    }
  });

  test('provider path: explicit model of that provider is honoured', async () => {
    const { status, info } = await chat(app, '/claude/v1/chat/completions', chatBody('claude-fable'));
    assert.equal(status, 200);
    assert.ok(info.args.includes('fable'));
  });

  test('provider path with another provider\'s model -> 400', async () => {
    assertError(await chat(app, '/gemini/v1/chat/completions', chatBody('claude-opus')), 400, 'model_provider_mismatch');
    assertError(await chat(app, '/codex/v1/chat/completions', chatBody('gemini-neon')), 400, 'model_provider_mismatch');
  });

  test('prompt is built from all messages, system first, text parts only', async () => {
    const { info } = await chat(app, '/v1/chat/completions', {
      model: 'gemini-neon',
      messages: [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer' },
        { role: 'system', content: 'Be brief.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Part one' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'text', text: 'Part two' },
          ],
        },
      ],
    });
    assert.equal(
      info.prompt,
      'System: Be brief.\n\nUser: First question\n\nAssistant: First answer\n\nUser: Part one\nPart two',
    );
  });

  test('prompt with shell metacharacters reaches the CLI unchanged via stdin', async () => {
    const nasty = '$(touch /tmp/pwned) `id` ; rm -rf ~ && echo "hi" | cat \'x\' --json -o /etc/passwd';
    const { status, info } = await chat(app, '/v1/chat/completions', chatBody('codex-astra', nasty));
    assert.equal(status, 200);
    assert.equal(info.prompt, `User: ${nasty}`);
    assert.ok(!info.args.some((arg) => arg.includes('pwned')));
  });

  test('stream: true returns SSE with one content chunk, a stop chunk and [DONE]', async () => {
    const res = await app.post('/v1/chat/completions', chatBody('gemini-neon', 'Hello', { stream: true }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const text = await res.text();
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    const events = text.split('\n\n').filter(Boolean);
    assert.equal(events.length, 3);
    assert.ok(events.every((event) => event.startsWith('data: ')));
    const [first, last] = events.slice(0, 2).map((event) => JSON.parse(event.slice(6)));
    assert.equal(first.object, 'chat.completion.chunk');
    assert.match(first.id, /^chatcmpl-/);
    assert.equal(first.model, 'gemini-neon');
    assert.equal(first.choices[0].finish_reason, null);
    assert.equal(JSON.parse(first.choices[0].delta.content).prompt, 'User: Hello');
    assert.equal(last.object, 'chat.completion.chunk');
    assert.equal(last.id, first.id);
    assert.deepEqual(last.choices[0].delta, {});
    assert.equal(last.choices[0].finish_reason, 'stop');
    assert.equal(events[2], 'data: [DONE]');
  });

  test('stream: true with a CLI failure returns plain JSON error, not SSE', async () => {
    const res = await app.post('/v1/chat/completions', chatBody('gemini-neon', '[[fake:ratelimit]]', { stream: true }));
    assert.equal(res.status, 429);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal((await res.json()).error.code, 'rate_limit_exceeded');
  });

  test('rate-limit output -> 429 for each provider', async () => {
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      const result = await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:ratelimit]]'));
      assertError(result, 429, 'rate_limit_exceeded');
      assert.equal(result.json.error.type, 'rate_limit_error');
    }
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:resource-exhausted]]')), 429);
  });

  test('claude is_error JSON: usage limit -> 429, not logged in -> 503', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody('claude-opus', '[[fake:claude-limit]]')), 429, 'rate_limit_exceeded');
    assertError(await chat(app, '/v1/chat/completions', chatBody('claude-opus', '[[fake:claude-not-logged-in]]')), 503, 'cli_not_signed_in');
  });

  test('gemini-web exit 3 (not signed in) -> 503', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:notsignedin]]')), 503, 'cli_not_signed_in');
  });

  test('gemini-web exit 4 (timed out) -> 503', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:timeout4]]')), 503, 'cli_timeout');
  });

  test('gemini-web exit 3 whose output shows a rate limit -> 429', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:exit3-quota]]')), 429, 'rate_limit_exceeded');
  });

  test('other CLI failures and unreadable output -> 503', async () => {
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:crash]]')), 503, 'cli_error');
    }
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:badjson]]')), 503, 'cli_bad_output');
    assertError(await chat(app, '/v1/chat/completions', chatBody('claude-sonnet', '[[fake:badjson]]')), 503, 'cli_bad_output');
  });

  test('error responses never echo CLI output', async () => {
    const { json } = await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:crash]]'));
    assert.doesNotMatch(JSON.stringify(json), /launch browser/);
  });

  test('invalid JSON -> 400', async () => {
    const res = await app.post('/v1/chat/completions', '{"model": "gemini-neon", ');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'invalid_json');
  });

  test('missing or empty messages -> 400', async () => {
    assertError(await chat(app, '/v1/chat/completions', { model: 'gemini-neon' }), 400, 'invalid_messages');
    assertError(await chat(app, '/v1/chat/completions', { model: 'gemini-neon', messages: [] }), 400, 'invalid_messages');
    assertError(await chat(app, '/v1/chat/completions', { model: 'gemini-neon', messages: 'hi' }), 400, 'invalid_messages');
  });

  test('missing model without a provider path -> 400', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody(undefined)), 400, 'model_required');
  });

  test('unknown model -> 404 model_not_found', async () => {
    assertError(await chat(app, '/v1/chat/completions', chatBody('gpt-4o')), 404, 'model_not_found');
    assertError(await chat(app, '/claude/v1/chat/completions', chatBody('claude-haiku')), 404, 'model_not_found');
    assertError(await chat(app, '/v1/chat/completions', chatBody('*')), 404, 'model_not_found');
  });

  test('unknown path -> 404 OpenAI error JSON', async () => {
    for (const path of ['/', '/nope', '/v1/completions', '/mistral/v1/models', '/mistral/v1/chat/completions']) {
      const res = await app.get(path);
      assert.equal(res.status, 404, path);
      const json = await res.json();
      assert.equal(json.error.code, 'not_found');
      assert.equal(typeof json.error.message, 'string');
    }
  });

  test('wrong method on a known path -> 405', async () => {
    assert.equal((await app.get('/v1/chat/completions')).status, 405);
    assert.equal((await app.post('/v1/models', {})).status, 405);
  });

  test('gemini-web calls are serialised', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => chat(app, '/v1/chat/completions', chatBody('gemini-hydrogen', '[[fake:slow]]'))),
    );
    const spans = results.map((r) => r.info).sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i += 1) {
      assert.ok(spans[i].start >= spans[i - 1].end, 'gemini runs must not overlap');
    }
  });

  test('claude and codex calls run concurrently', async () => {
    const results = await Promise.all([
      chat(app, '/v1/chat/completions', chatBody('claude-sonnet', '[[fake:slow]]')),
      chat(app, '/v1/chat/completions', chatBody('codex-astra', '[[fake:slow]]')),
    ]);
    const [a, b] = results.map((r) => r.info);
    assert.ok(a.start < b.end && b.start < a.end, 'runs should overlap');
  });

  test('logs one line per request with time, path, model, status and duration', async () => {
    app.logs.length = 0;
    await chat(app, '/v1/chat/completions', chatBody('high', 'super-secret-prompt'));
    await app.get('/nope?token=abc123');
    assert.equal(app.logs.length, 2);
    assert.match(
      app.logs[0],
      /^\d{4}-\d\d-\d\dT[\d:.]+Z POST \/v1\/chat\/completions model=high->gemini-carbon status=200 durationMs=\d+$/,
    );
    assert.match(app.logs[1], /GET \/nope model=- status=404 durationMs=\d+$/);
    assert.doesNotMatch(app.logs.join('\n'), /super-secret-prompt|abc123/);
  });
});

describe('failure modes needing their own server', () => {
  test('missing binary (ENOENT) -> 503', async () => {
    const app = await launch({
      GEMINI_WEB_BIN: '/nonexistent/gemini-web',
      CLAUDE_BIN: 'definitely-not-a-real-binary-xyz',
      CODEX_BIN: '/nonexistent/codex',
    });
    try {
      for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
        assertError(await chat(app, '/v1/chat/completions', chatBody(model)), 503, 'cli_not_found');
      }
    } finally {
      await app.close();
    }
  });

  test('BRIDGE_TIMEOUT_MS kills a hung CLI and returns 503', async () => {
    const app = await launch({ BRIDGE_TIMEOUT_MS: '300' });
    try {
      const started = Date.now();
      const result = await chat(app, '/v1/chat/completions', chatBody('claude-sonnet', '[[fake:hang]]'));
      assertError(result, 503, 'cli_timeout');
      assert.ok(Date.now() - started < 5000, 'child should be killed promptly');
    } finally {
      await app.close();
    }
  });

  test('BRIDGE_MAX_CONCURRENT=1 serialises claude and codex', async () => {
    const app = await launch({ BRIDGE_MAX_CONCURRENT: '1' });
    try {
      const results = await Promise.all([
        chat(app, '/v1/chat/completions', chatBody('claude-sonnet', '[[fake:slow]]')),
        chat(app, '/v1/chat/completions', chatBody('codex-astra', '[[fake:slow]]')),
      ]);
      const [a, b] = results.map((r) => r.info).sort((x, y) => x.start - y.start);
      assert.ok(b.start >= a.end);
    } finally {
      await app.close();
    }
  });

  test('caps: 429 once the cap is exceeded, without calling the CLI, and the window slides', async () => {
    let clock = 1_000_000;
    let calls = 0;
    const run = async () => {
      calls += 1;
      return {
        code: 0, signal: null, stderr: '', timedOut: false, aborted: false, spawnError: null,
        stdout: JSON.stringify({ response: 'ok' }),
      };
    };
    const app = await launch({ BRIDGE_CAPS: 'gemini-carbon=2/5h, gemini-neon=1/10m' }, { run, now: () => clock });
    try {
      const send = async (model) => (await app.post('/v1/chat/completions', chatBody(model))).status;
      assert.equal(await send('gemini-carbon'), 200);
      assert.equal(await send('high'), 200); // the alias counts against the same model
      const capped = await chat(app, '/v1/chat/completions', chatBody('gemini-carbon'));
      assertError(capped, 429, 'local_cap_exceeded');
      assert.equal(calls, 2, 'capped request must not reach the CLI');

      assert.equal(await send('gemini-neon'), 200);
      assert.equal(await send('gemini-neon'), 429);
      assert.equal(await send('gemini-hydrogen'), 200); // uncapped model
      assert.equal(await send('gemini-hydrogen'), 200);

      clock += 10 * 60_000 + 1;
      assert.equal(await send('gemini-neon'), 200); // 10m window has passed
      assert.equal(await send('gemini-carbon'), 429); // 5h window has not
      clock += 5 * 3_600_000;
      assert.equal(await send('gemini-carbon'), 200);
    } finally {
      await app.close();
    }
  });

  test('caps are off by default', async () => {
    const run = async () => ({
      code: 0, signal: null, stderr: '', timedOut: false, aborted: false, spawnError: null,
      stdout: JSON.stringify({ response: 'ok', usage: { prompt_tokens: 3, completion_tokens: 4 } }),
    });
    const app = await launch({}, { run });
    try {
      for (let i = 0; i < 5; i += 1) {
        assert.equal((await app.post('/v1/chat/completions', chatBody('gemini-carbon'))).status, 200);
      }
      const res = await app.post('/v1/chat/completions', chatBody('gemini-carbon'));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.choices[0].message.content, 'ok');
      assert.deepEqual(json.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
    } finally {
      await app.close();
    }
  });
});

describe('units', () => {
  test('parseCaps', () => {
    assert.deepEqual([...parseCaps('')], []);
    assert.deepEqual([...parseCaps(undefined)], []);
    assert.deepEqual(
      [...parseCaps('gemini-carbon=10/5h,Gemini-Neon=30/30m, x=1/1d,y=2/45s')],
      [
        ['gemini-carbon', { limit: 10, windowMs: 18_000_000 }],
        ['gemini-neon', { limit: 30, windowMs: 1_800_000 }],
        ['x', { limit: 1, windowMs: 86_400_000 }],
        ['y', { limit: 2, windowMs: 45_000 }],
      ],
    );
    assert.throws(() => parseCaps('gemini-carbon=ten/5h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon'), /Invalid BRIDGE_CAPS/);
  });

  test('Caps sliding window', () => {
    let clock = 0;
    const caps = new Caps('m=2/1m', () => clock);
    assert.equal(caps.tryAcquire('m'), true);
    clock = 30_000;
    assert.equal(caps.tryAcquire('m'), true);
    assert.equal(caps.tryAcquire('m'), false);
    clock = 60_001; // first hit has left the window, second has not
    assert.equal(caps.tryAcquire('m'), true);
    assert.equal(caps.tryAcquire('m'), false);
    assert.equal(caps.tryAcquire('other'), true);
  });

  test('resolveModel', () => {
    assert.equal(resolveModel('CLAUDE-Fable'), 'claude-fable');
    assert.equal(resolveModel('HIGH'), 'gemini-carbon');
    assert.equal(resolveModel(undefined, 'codex'), 'codex-astra');
    assert.equal(resolveModel('low', 'claude'), 'claude-sonnet');
    assert.throws(() => resolveModel(42), (e) => e.status === 400);
    assert.throws(() => resolveModel('__proto__'), (e) => e.status === 404 && e.code === 'model_not_found');
  });

  test('buildPrompt', () => {
    assert.equal(
      buildPrompt([
        { role: 'developer', content: 'Rules' },
        { role: 'user', content: 'Hi' },
      ]),
      'System: Rules\n\nUser: Hi',
    );
    assert.throws(() => buildPrompt([{ role: 'user', content: '' }]), (e) => e.status === 400);
    assert.throws(() => buildPrompt(['nope']), (e) => e.status === 400);
    assert.throws(() => buildPrompt([{ role: 'user', content: 5 }]), (e) => e.status === 400);
  });

  test('loopback guard', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1']) assert.equal(isLoopback(host), true, host);
    for (const host of ['0.0.0.0', '192.168.1.10', '::', 'example.com']) assert.equal(isLoopback(host), false, host);
    assert.throws(() => start({ BRIDGE_HOST: '0.0.0.0', BRIDGE_PORT: '0' }), /Refusing to bind non-loopback/);
  });
});
