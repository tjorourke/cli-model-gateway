import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Caps, parseCaps } from '../src/caps.js';
import { geminiModeMatches, geminiReportedMode, grokModelMatches, runCli } from '../src/cli.js';
import { Limiter, QueueFullError } from '../src/limiter.js';
import { resolveModel } from '../src/models.js';
import { buildPrompt } from '../src/prompt.js';
import { createApp, isLoopback, portEnv, start } from '../src/server.js';

// Every CLI binary points at the fake, so no real CLI is ever called.
const FAKE = fileURLToPath(new URL('../fixtures/fake-cli.js', import.meta.url));
const FAKE_GROK = fileURLToPath(new URL('../fixtures/fake-grok-web.js', import.meta.url));
const SERVER = fileURLToPath(new URL('../src/server.js', import.meta.url));
const CLI_MODULE = new URL('../src/cli.js', import.meta.url).href;
// Scratch directory for state files and PID files; nothing is written to the home directory.
const TMP = mkdtempSync(path.join(tmpdir(), 'cli-openai-bridge-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
const FAKE_ENV = {
  GEMINI_WEB_BIN: FAKE, CLAUDE_BIN: FAKE, CODEX_BIN: FAKE, GROK_WEB_BIN: FAKE_GROK,
  BRIDGE_CAPS_STATE: path.join(TMP, 'default-caps.json'),
  // No profiles file: the zero-config single profile, never the user's own file.
  CLAUDE_PROFILES_FILE: path.join(TMP, 'no-such-claude-profiles.json'),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await sleep(25);
  }
  return check();
}
let pidFileCount = 0;
const newPidFile = () => path.join(TMP, `pids-${(pidFileCount += 1)}.json`);
const readPids = (file) => waitFor(() => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
});
/** A fake low-level runner that answers like gemini-web --json. */
const okRun = (extra = {}) => async ({ args }) => ({
  code: 0, signal: null, stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null,
  stdout: JSON.stringify({ model: args[1], response: 'ok', ...extra }),
});
const ALL_MODELS = [
  'gemini-carbon', 'gemini-neon', 'gemini-hydrogen',
  'claude-opus', 'claude-sonnet', 'claude-fable', 'claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6',
  'codex-astra',
  'grok-web-expert', 'grok-web-fast',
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
    assert.deepEqual(await ids('/claude/v1/models'), ['claude-opus', 'claude-sonnet', 'claude-fable', 'claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6']);
    assert.deepEqual(await ids('/codex/v1/models'), ['codex-astra']);
    assert.deepEqual(await ids('/grok/v1/models'), ['grok-web-expert', 'grok-web-fast']);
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
    // --timeout 100: gemini-web gives up by itself before the bridge's 120 s kill.
    assert.deepEqual(info.args, ['--model', 'carbon', '--json', '--timeout', '100']);
    assert.equal(info.prompt, 'User: Hello');
  });

  test('claude chat completion maps usage, disables tools and loads no MCP servers', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('claude-opus'));
    assert.equal(status, 200);
    assert.equal(json.model, 'claude-opus');
    assert.deepEqual(info.args, [
      '-p', '--model', 'opus', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--no-session-persistence', '--strict-mcp-config',
    ]);
    assert.equal(info.args.includes('--mcp-config'), false);
    assert.deepEqual(json.usage, { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 });
  });

  test('codex chat completion reads the -o file and deletes it', async () => {
    const { status, json, info } = await chat(app, '/v1/chat/completions', chatBody('codex-astra'));
    assert.equal(status, 200);
    assert.equal(json.model, 'codex-astra');
    assert.deepEqual(info.args, [
      'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-s', 'read-only', '-m', 'gpt-6.3-astra', '-o', info.outFile, '-',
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
    assert.deepEqual(info.args, ['--model', 'hydrogen', '--json', '--timeout', '100']);
  });

  test('every model maps to the right CLI model', async () => {
    const expected = {
      'gemini-carbon': 'carbon', 'gemini-neon': 'neon', 'gemini-hydrogen': 'hydrogen',
      'claude-opus': 'opus', 'claude-sonnet': 'sonnet', 'claude-fable': 'fable', 'claude-fable-5-2': 'claude-fable-5-2', 'claude-opus-5-6': 'claude-opus-5-6', 'claude-sonnet-5-6': 'claude-sonnet-5-6',
      'codex-astra': 'gpt-6.3-astra',
      'grok-web-expert': 'Expert', 'grok-web-fast': 'Fast',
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
      assert.deepEqual(info.args, ['--model', cliModel, '--json', '--timeout', '100']);
    }
  });

  test('provider path: missing model or "*" uses the provider default', async () => {
    const cases = [
      ['/gemini/v1/chat/completions', undefined, 'gemini', 'neon'],
      ['/gemini/v1/chat/completions', '*', 'gemini', 'neon'],
      ['/claude/v1/chat/completions', undefined, 'claude', 'sonnet'],
      ['/claude/v1/chat/completions', '*', 'claude', 'sonnet'],
      ['/codex/v1/chat/completions', undefined, 'codex', 'gpt-6.3-astra'],
      ['/grok/v1/chat/completions', undefined, 'grok', 'Expert'],
      ['/grok/v1/chat/completions', '*', 'grok', 'Expert'],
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
      ['/grok/v1/chat/completions', 'high', 'Expert'],
      ['/grok/v1/chat/completions', 'medium', 'Expert'],
      ['/grok/v1/chat/completions', 'low', 'Fast'],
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
    // claude-fable-5-2 passes the pinned model ID, not the "fable" alias.
    for (const path of ['/claude/v1/chat/completions', '/claude/primary/v1/chat/completions']) {
      const pinned = await chat(app, path, chatBody('claude-fable-5-2'));
      assert.equal(pinned.status, 200, path);
      assert.equal(pinned.json.model, 'claude-fable-5-2');
      assert.equal(pinned.info.provider, 'claude');
      assert.equal(pinned.info.args[pinned.info.args.indexOf('--model') + 1], 'claude-fable-5-2');
      assert.ok(!pinned.info.args.includes('fable'), path);
    }
  });

  test('provider path with another provider\'s model -> 400', async () => {
    assertError(await chat(app, '/gemini/v1/chat/completions', chatBody('claude-opus')), 400, 'model_provider_mismatch');
    assertError(await chat(app, '/codex/v1/chat/completions', chatBody('gemini-neon')), 400, 'model_provider_mismatch');
    assertError(await chat(app, '/grok/v1/chat/completions', chatBody('gemini-neon')), 400, 'model_provider_mismatch');
    assertError(await chat(app, '/claude/v1/chat/completions', chatBody('grok-web-expert')), 400, 'model_provider_mismatch');
    assertError(await chat(app, '/gemini/v1/chat/completions', chatBody('grok-web-fast')), 400, 'model_provider_mismatch');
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

  test('numeric 429 on stderr -> 429 for each provider', async () => {
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:stderr-429]]')), 429, 'rate_limit_exceeded');
    }
  });

  test('a successful answer mentioning rate limits stays 200', async () => {
    const text = 'Explain the 429 rate limit, quota and RESOURCE_EXHAUSTED errors, and how to log in';
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      const { status, info } = await chat(app, '/v1/chat/completions', chatBody(model, text));
      assert.equal(status, 200, model);
      assert.equal(info.prompt, `User: ${text}`);
    }
  });

  test('rate-limit words on stdout do not turn another failure into 429', async () => {
    for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra']) {
      assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:stdout-ratelimit-crash]]')), 503, 'cli_error');
    }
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

  test('grok-web chat completion: --model is always passed, prompt on stdin', async () => {
    const { status, json, info } = await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert'));
    assert.equal(status, 200);
    assert.equal(json.model, 'grok-web-expert');
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.deepEqual(json.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    assert.equal(info.provider, 'grok');
    // --timeout 100: grok-web gives up by itself before the bridge's 120 s kill.
    assert.deepEqual(info.args, ['--model', 'Expert', '--json', '--timeout', '100']);
    assert.equal(info.prompt, 'User: Hello');
    assert.deepEqual(info.cwdEntries, []);
    assert.equal(existsSync(info.cwd), false);

    const fast = await chat(app, '/v1/chat/completions', chatBody('Grok-Web-FAST'));
    assert.equal(fast.status, 200);
    assert.equal(fast.json.model, 'Grok-Web-FAST');
    assert.deepEqual(fast.info.args, ['--model', 'Fast', '--json', '--timeout', '100']);
    // The picker label may be longer than the name that was asked for.
    assert.equal((await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-fast', '[[fake:grok-label]]'))).status, 200);
  });

  test('grok-web relogin_required (exit 41 or JSON error) -> 503 grok_relogin_required', async () => {
    for (const scenario of ['grok-relogin', 'grok-relogin-exit-only', 'grok-relogin-json-only']) {
      const result = await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert', `[[fake:${scenario}]]`));
      assertError(result, 503, 'grok_relogin_required');
      assert.equal(result.json.error.type, 'server_error');
      assert.doesNotMatch(JSON.stringify(result.json), /cloudflare|signed_out/, 'the reason is not echoed');
    }
    // Exit code 41 means nothing for the other CLIs.
    assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon', '[[fake:grok-relogin-exit-only]]')), 503, 'cli_not_signed_in');
  });

  test('grok-web timeout (exit 4) -> 503 cli_timeout, as for gemini-web', async () => {
    assertError(await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert', '[[fake:grok-timeout]]')), 503, 'cli_timeout');
    assertError(await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-fast', '[[fake:timeout4]]')), 503, 'cli_timeout');
  });

  test('grok-web errors and bad output -> 503, rate limits on stderr -> 429', async () => {
    const send = (scenario) => chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert', `[[fake:${scenario}]]`));
    assertError(await send('grok-error'), 503, 'cli_error');
    assertError(await send('grok-error-exit0'), 503, 'cli_error');
    assertError(await send('crash'), 503, 'cli_error');
    assertError(await send('badjson'), 503, 'cli_bad_output');
    assertError(await send('grok-not-ok'), 503, 'cli_bad_output');
    assertError(await send('ratelimit'), 429, 'rate_limit_exceeded');
    assertError(await send('stdout-ratelimit-crash'), 503, 'cli_error');
    assert.doesNotMatch(JSON.stringify((await send('grok-error')).json), /browser closed/);
  });

  test('grok-web answering with another model -> 503 grok_model_mismatch', async () => {
    for (const model of ['grok-web-expert', 'grok-web-fast']) {
      assertError(await chat(app, '/grok/v1/chat/completions', chatBody(model, '[[fake:grok-wrong-model]]')), 503, 'grok_model_mismatch');
    }
  });

  test('grok-web calls are serialised, separately from gemini-web', async () => {
    const [a, b, g] = (await Promise.all([
      chat(app, '/grok/v1/chat/completions', chatBody('grok-web-fast', '[[fake:slow]]')),
      chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert', '[[fake:slow]]')),
      chat(app, '/gemini/v1/chat/completions', chatBody('gemini-hydrogen', '[[fake:slow]]')),
    ])).map((r) => r.info);
    const [first, second] = [a, b].sort((x, y) => x.start - y.start);
    assert.ok(second.start >= first.end, 'grok runs must not overlap');
    assert.ok(g.start < second.end && first.start < g.end, 'gemini runs alongside grok');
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
      GROK_WEB_BIN: '/nonexistent/grok-web',
    });
    try {
      for (const model of ['gemini-neon', 'claude-sonnet', 'codex-astra', 'grok-web-expert']) {
        assertError(await chat(app, '/v1/chat/completions', chatBody(model)), 503, 'cli_not_found');
      }
    } finally {
      await app.close();
    }
  });

  test('claude and codex default to an 840 s hard cap (with 180 s idle timeout), while gemini-web and grok-web stay at 120 s', async () => {
    const seen = [];
    // Answers in each CLI's own format: claude prints a JSON result, codex writes its -o file.
    const run = async (options) => {
      seen.push(options.timeoutMs);
      const base = { code: 0, signal: null, stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null };
      if (options.provider === 'claude') return { ...base, stdout: JSON.stringify({ type: 'result', result: 'ok', is_error: false }) };
      if (options.provider === 'codex') {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(options.args[options.args.indexOf('-o') + 1], 'ok\n');
        return { ...base, stdout: '' };
      }
      if (options.provider === 'grok') return { ...base, stdout: JSON.stringify({ ok: true, model: options.args[1], response: 'ok' }) };
      return okRun()(options);
    };
    const app = await launch({}, { run });
    try {
      const cases = [
        ['/claude/v1/chat/completions', 'claude-sonnet', 840_000],
        ['/codex/v1/chat/completions', 'codex-astra', 840_000],
        ['/gemini/v1/chat/completions', 'gemini-neon', 120_000],
        ['/grok/v1/chat/completions', 'grok-web-expert', 120_000],
      ];
      for (const [route, model, expected] of cases) {
        seen.length = 0;
        assert.equal((await app.post(route, chatBody(model))).status, 200, model);
        assert.equal(seen.length, 1, model);
        assert.ok(seen[0] > expected - 5000 && seen[0] <= expected, model + ' got ' + seen[0]);
      }
    } finally {
      await app.close();
    }
  });

  test('BRIDGE_HEAVY_TIMEOUT_MS changes only claude and codex, and BRIDGE_TIMEOUT_MS overrides every provider', async () => {
    const seen = [];
    // Answers in each CLI's own format: claude prints a JSON result, codex writes its -o file.
    const run = async (options) => {
      seen.push(options.timeoutMs);
      const base = { code: 0, signal: null, stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null };
      if (options.provider === 'claude') return { ...base, stdout: JSON.stringify({ type: 'result', result: 'ok', is_error: false }) };
      if (options.provider === 'codex') {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(options.args[options.args.indexOf('-o') + 1], 'ok\n');
        return { ...base, stdout: '' };
      }
      if (options.provider === 'grok') return { ...base, stdout: JSON.stringify({ ok: true, model: options.args[1], response: 'ok' }) };
      return okRun()(options);
    };
    for (const [env, claude, gemini] of [
      [{ BRIDGE_HEAVY_TIMEOUT_MS: '5000' }, 5000, 120_000],
      [{ BRIDGE_TIMEOUT_MS: '2000', BRIDGE_HEAVY_TIMEOUT_MS: '5000' }, 2000, 2000],
    ]) {
      const app = await launch(env, { run });
      try {
        seen.length = 0;
        assert.equal((await app.post('/codex/v1/chat/completions', chatBody('codex-astra'))).status, 200);
        assert.ok(seen[0] > claude - 1000 && seen[0] <= claude, 'codex got ' + seen[0]);
        seen.length = 0;
        assert.equal((await app.post('/gemini/v1/chat/completions', chatBody('gemini-neon'))).status, 200);
        assert.ok(seen[0] > gemini - 1000 && seen[0] <= gemini, 'gemini got ' + seen[0]);
      } finally {
        await app.close();
      }
    }
  });

  test('idle timeout: active output resets timer and succeeds past BRIDGE_IDLE_TIMEOUT_MS', async () => {
    const app = await launch({ BRIDGE_IDLE_TIMEOUT_MS: '250', BRIDGE_MAX_TIMEOUT_MS: '4000' });
    try {
      const started = Date.now();
      const result = await chat(app, '/claude/v1/chat/completions', chatBody('claude-sonnet', '[[fake:stream-slow]]'));
      assert.equal(result.status, 200);
      assert.ok(Date.now() - started >= 500, 'should run longer than idle timeout while streaming');
    } finally {
      await app.close();
    }
  });

  test('idle timeout: silent hang is killed at BRIDGE_IDLE_TIMEOUT_MS well before hard cap', async () => {
    const app = await launch({ BRIDGE_IDLE_TIMEOUT_MS: '250', BRIDGE_MAX_TIMEOUT_MS: '5000' });
    try {
      const started = Date.now();
      const result = await chat(app, '/claude/v1/chat/completions', chatBody('claude-sonnet', '[[fake:hang]]'));
      assertError(result, 503, 'cli_timeout');
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2500, 'silent hang should be stopped by idle timer, took ' + elapsed + 'ms');
    } finally {
      await app.close();
    }
  });

  test('idle timeout: hard cap BRIDGE_MAX_TIMEOUT_MS still bounds a runaway streaming process', async () => {
    const app = await launch({ BRIDGE_IDLE_TIMEOUT_MS: '300', BRIDGE_MAX_TIMEOUT_MS: '600' });
    try {
      const started = Date.now();
      const result = await chat(app, '/codex/v1/chat/completions', chatBody('codex-astra', '[[fake:runaway-stream]]'));
      assertError(result, 503, 'cli_timeout');
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 500 && elapsed < 3000, 'hard cap should kill runaway process promptly, took ' + elapsed + 'ms');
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

  test('BRIDGE_TIMEOUT_MS kills a hung grok-web and returns 503 cli_timeout', async () => {
    const app = await launch({ BRIDGE_TIMEOUT_MS: '400' });
    try {
      const pidFile = newPidFile();
      const started = Date.now();
      const result = await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-expert', `[[fake:tree-hang]] [[pidfile:${pidFile}]]`));
      assertError(result, 503, 'cli_timeout');
      assert.ok(Date.now() - started < 5000, 'child should be killed promptly');
      const { pid, grandchild } = await readPids(pidFile);
      assert.ok(await waitFor(() => !alive(pid) && !alive(grandchild)), 'grok-web and its descendant must be gone');
    } finally {
      await app.close();
    }
  });

  test('grok-web output over 8 MiB -> killed, 503 cli_output_too_large', async () => {
    const app = await launch();
    try {
      assertError(await chat(app, '/grok/v1/chat/completions', chatBody('grok-web-fast', '[[fake:flood]]')), 503, 'cli_output_too_large');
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
    const run = (options) => {
      calls += 1;
      return okRun()(options);
    };
    const app = await launch(
      { BRIDGE_CAPS: 'gemini-carbon=2/5h, gemini-neon=1/10m', BRIDGE_CAPS_STATE: path.join(TMP, 'slide-caps.json') },
      { run, now: () => clock },
    );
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

  test('caps: the slot is taken at dispatch, so a request dropped in the queue costs nothing', async () => {
    let release;
    let calls = 0;
    const run = (options) => {
      calls += 1;
      return new Promise((resolve) => (release = () => resolve(okRun()(options))));
    };
    const stateFile = path.join(TMP, 'dispatch-caps.json');
    const app = await launch({ BRIDGE_CAPS: 'gemini-carbon=2/5h', BRIDGE_CAPS_STATE: stateFile }, { run });
    try {
      const first = app.post('/v1/chat/completions', chatBody('gemini-carbon'));
      await waitFor(() => calls === 1);
      // Second request waits behind the first (gemini is serialised), then disconnects.
      const abort = new AbortController();
      const second = fetch(`${app.base}/v1/chat/completions`, {
        method: 'POST', body: JSON.stringify(chatBody('gemini-carbon')), signal: abort.signal,
      });
      await sleep(100);
      abort.abort();
      await assert.rejects(second);
      await waitFor(() => app.logs.some((line) => line.includes('status=499')));
      release();
      assert.equal((await first).status, 200);
      assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).hits['gemini-carbon'].length, 1);
      // One slot is still free: the dropped request did not use it.
      const third = app.post('/v1/chat/completions', chatBody('gemini-carbon'));
      await waitFor(() => calls === 2);
      release();
      assert.equal((await third).status, 200);
      assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-carbon')), 429, 'local_cap_exceeded');
      assert.equal(calls, 2);
    } finally {
      await app.close();
    }
  });

  test('caps survive a restart through BRIDGE_CAPS_STATE', async () => {
    const env = { BRIDGE_CAPS: 'gemini-carbon=1/5h', BRIDGE_CAPS_STATE: path.join(TMP, 'restart-caps.json') };
    let app = await launch(env, { run: okRun() });
    assert.equal((await app.post('/v1/chat/completions', chatBody('gemini-carbon'))).status, 200);
    await app.close();
    app = await launch(env, { run: okRun() });
    try {
      assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-carbon')), 429, 'local_cap_exceeded');
    } finally {
      await app.close();
    }
  });

  test('BRIDGE_MAX_QUEUE: 503 bridge_busy when the waiting queue is full', async () => {
    const releases = [];
    const run = (options) => new Promise((resolve) => releases.push(() => resolve(okRun()(options))));
    const app = await launch({ BRIDGE_MAX_QUEUE: '1' }, { run });
    try {
      const running = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await waitFor(() => releases.length === 1);
      const queued = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await sleep(100);
      assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon')), 503, 'bridge_busy');
      releases[0]();
      assert.equal((await running).status, 200);
      await waitFor(() => releases.length === 2);
      releases[1]();
      assert.equal((await queued).status, 200);
    } finally {
      await app.close();
    }
  });

  test('BRIDGE_MAX_QUEUE=0: nothing waits, a busy bridge answers 503 bridge_busy at once', async () => {
    const releases = [];
    const run = (options) => new Promise((resolve) => releases.push(() => resolve(okRun()(options))));
    const app = await launch({ BRIDGE_MAX_QUEUE: '0' }, { run });
    try {
      const running = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await waitFor(() => releases.length === 1);
      assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon')), 503, 'bridge_busy');
      releases[0]();
      assert.equal((await running).status, 200);
      // Free again: the next request starts straight away.
      const next = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await waitFor(() => releases.length === 2);
      releases[1]();
      assert.equal((await next).status, 200);
    } finally {
      await app.close();
    }
  });

  test('the deadline includes queue time: the CLI gets only what is left of it', async () => {
    const timeouts = [];
    const run = async (options) => {
      timeouts.push(options.timeoutMs);
      await sleep(250);
      return okRun()(options);
    };
    const app = await launch({ BRIDGE_TIMEOUT_MS: '2000' }, { run });
    try {
      const first = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await waitFor(() => timeouts.length === 1);
      const second = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      assert.equal((await first).status, 200);
      assert.equal((await second).status, 200);
      assert.ok(timeouts[0] > 1900 && timeouts[0] <= 2000, `first got ${timeouts[0]}`);
      // The second request waited for most of the first one's 250 ms.
      assert.ok(timeouts[1] > 1000 && timeouts[1] <= 1850, `second got ${timeouts[1]}`);
    } finally {
      await app.close();
    }
  });

  test('a request whose deadline passed in the queue -> 503 bridge_busy without calling the CLI', async () => {
    let calls = 0;
    const run = async (options) => {
      calls += 1;
      await sleep(400); // longer than the whole deadline of the request queued behind it
      return okRun()(options);
    };
    const app = await launch({ BRIDGE_TIMEOUT_MS: '150', BRIDGE_CAPS: 'gemini-neon=5/1h', BRIDGE_CAPS_STATE: path.join(TMP, 'deadline-caps.json') }, { run });
    try {
      const first = app.post('/v1/chat/completions', chatBody('gemini-neon'));
      await waitFor(() => calls === 1);
      const queued = await chat(app, '/v1/chat/completions', chatBody('gemini-neon'));
      assertError(queued, 503, 'bridge_busy');
      assert.equal((await first).status, 200);
      assert.equal(calls, 1, 'the expired request must not reach the CLI');
      // It did not use up a cap slot either: 4 of 5 are left.
      for (let i = 0; i < 4; i += 1) assert.equal((await app.post('/v1/chat/completions', chatBody('gemini-neon'))).status, 200);
      assertError(await chat(app, '/v1/chat/completions', chatBody('gemini-neon')), 429, 'local_cap_exceeded');
    } finally {
      await app.close();
    }
  });

  test('keep-alive timeouts sit above the gateway\'s pooled connection reuse', async () => {
    const { server } = createApp({ env: FAKE_ENV, log: () => {} });
    assert.equal(server.keepAliveTimeout, 120_000);
    assert.equal(server.headersTimeout, 125_000);
  });

  test('process exit kills active CLI process groups synchronously', async () => {
    const pidFile = newPidFile();
    // A stand-in bridge: starts a CLI with a descendant, then dies of an uncaught exception.
    const script = `
      import { readFileSync } from 'node:fs';
      import { runCli } from ${JSON.stringify(CLI_MODULE)};
      runCli({ bin: ${JSON.stringify(FAKE)}, args: ['-p'], input: ${JSON.stringify(`[[fake:tree-hang]] [[pidfile:${pidFile}]]`)}, cwd: ${JSON.stringify(TMP)}, timeoutMs: 60000 });
      const timer = setInterval(() => {
        try { JSON.parse(readFileSync(${JSON.stringify(pidFile)}, 'utf8')); } catch { return; }
        clearInterval(timer);
        process.stdout.write('ready\\n', () => { throw new Error('bridge crashed'); });
      }, 25);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      const { pid, grandchild } = await readPids(pidFile);
      assert.ok(pid && grandchild);
      assert.equal(await exited, 1, 'the stand-in bridge dies of the uncaught exception');
      assert.ok(await waitFor(() => !alive(pid) && !alive(grandchild)), 'CLI and descendant must be gone');
    } finally {
      child.kill('SIGKILL');
    }
  });

  test('BRIDGE_PORT=0 binds an ephemeral port and logs the bound port', async () => {
    const server = spawn(process.execPath, [SERVER], {
      env: { ...process.env, ...FAKE_ENV, BRIDGE_PORT: '0', BRIDGE_HOST: '127.0.0.1', BRIDGE_CAPS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      let stdout = '';
      server.stdout.on('data', (chunk) => (stdout += chunk));
      const port = await waitFor(() => /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
      assert.ok(Number(port) > 0, `logged port ${port}`);
      assert.notEqual(Number(port), 18780);
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 200);
    } finally {
      server.kill('SIGKILL');
    }
  });

  test('an invalid BRIDGE_PORT stops the server at startup', async () => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, ...FAKE_ENV, BRIDGE_PORT: 'abc', BRIDGE_CAPS: '' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [code] = await new Promise((resolve) => child.on('close', (...result) => resolve(result)));
    assert.equal(code, 1);
    assert.match(stderr, /Invalid BRIDGE_PORT "abc"/);
  });

  test('timeout kills the whole process group, including a descendant that ignores SIGTERM', async () => {
    const app = await launch({ BRIDGE_TIMEOUT_MS: '400' });
    try {
      const pidFile = newPidFile();
      const started = Date.now();
      const result = await chat(app, '/v1/chat/completions', chatBody('claude-sonnet', `[[fake:tree-hang]] [[pidfile:${pidFile}]]`));
      assertError(result, 503, 'cli_timeout');
      assert.ok(Date.now() - started < 5000);
      const { pid, grandchild } = await readPids(pidFile);
      assert.ok(await waitFor(() => !alive(pid) && !alive(grandchild)), 'CLI and descendant must be gone');
    } finally {
      await app.close();
    }
  });

  test('client disconnect kills the whole process group', async () => {
    const app = await launch();
    try {
      const pidFile = newPidFile();
      const abort = new AbortController();
      const pending = fetch(`${app.base}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify(chatBody('codex-astra', `[[fake:tree-hang]] [[pidfile:${pidFile}]]`)),
        signal: abort.signal,
      });
      const { pid, grandchild } = await readPids(pidFile);
      assert.ok(alive(pid) && alive(grandchild));
      abort.abort();
      await assert.rejects(pending);
      assert.ok(await waitFor(() => !alive(pid) && !alive(grandchild)), 'CLI and descendant must be gone');
    } finally {
      await app.close();
    }
  });

  test('a descendant holding the pipes open cannot block the reply', async () => {
    const app = await launch();
    try {
      const pidFile = newPidFile();
      const started = Date.now();
      const { status, info } = await chat(app, '/v1/chat/completions', chatBody('gemini-neon', `[[fake:tree-exit]] [[pidfile:${pidFile}]]`));
      assert.equal(status, 200);
      assert.equal(info.provider, 'gemini');
      assert.ok(Date.now() - started < 5000, 'runCli must resolve soon after the CLI exits');
      const { grandchild } = await readPids(pidFile);
      assert.ok(await waitFor(() => !alive(grandchild)), 'the leftover descendant is killed');
    } finally {
      await app.close();
    }
  });

  test('SIGTERM shuts the server down and kills active CLIs', async () => {
    const pidFile = newPidFile();
    const server = spawn(process.execPath, [SERVER], {
      env: { ...process.env, ...FAKE_ENV, BRIDGE_PORT: '0', BRIDGE_HOST: '127.0.0.1', BRIDGE_CAPS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      let stdout = '';
      server.stdout.on('data', (chunk) => (stdout += chunk));
      const port = await waitFor(() => /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
      assert.ok(port, 'server should start');
      const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify(chatBody('claude-sonnet', `[[fake:tree-hang]] [[pidfile:${pidFile}]]`)),
      }).then((res) => res.status, () => 'closed');
      const { pid, grandchild } = await readPids(pidFile);
      assert.ok(alive(pid) && alive(grandchild));
      const exited = new Promise((resolve) => server.on('exit', (code) => resolve(code)));
      const started = Date.now();
      server.kill('SIGTERM');
      assert.equal(await exited, 0);
      assert.ok(Date.now() - started < 6000, 'shutdown must be bounded');
      assert.ok(await waitFor(() => !alive(pid) && !alive(grandchild)), 'CLI and descendant must be gone');
      await pending;
    } finally {
      server.kill('SIGKILL');
    }
  });

  test('CLI output over 8 MiB -> killed, 503 cli_output_too_large', async () => {
    const app = await launch();
    try {
      const started = Date.now();
      assertError(await chat(app, '/v1/chat/completions', chatBody('claude-sonnet', '[[fake:flood]]')), 503, 'cli_output_too_large');
      assert.ok(Date.now() - started < 5000);
    } finally {
      await app.close();
    }
  });

  test('runCli caps stderr as well and reports overflow', async () => {
    const result = await runCli({
      bin: process.execPath,
      args: ['-e', "process.stderr.write('x'.repeat(5000)); setInterval(() => {}, 1000);"],
      input: '', cwd: TMP, timeoutMs: 10_000, maxOutputBytes: 1000,
    });
    assert.equal(result.overflow, true);
    assert.equal(result.timedOut, false);
    assert.ok(result.stderr.length <= 1000);
  });

  test('gemini-web answering with another model -> 503 gemini_model_mismatch', async () => {
    const app = await launch();
    try {
      for (const model of ['gemini-carbon', 'gemini-neon', 'gemini-hydrogen']) {
        assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:wrong-model]]')), 503, 'gemini_model_mismatch');
        for (const scenario of ['label-enterprise', 'label-consumer']) {
          assert.equal((await chat(app, '/v1/chat/completions', chatBody(model, `[[fake:${scenario}]]`))).status, 200, `${model} ${scenario}`);
        }
        // activeMode is what counts: null (the label could not be read) or another mode
        // is a mismatch even though "model" carries the requested name.
        assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:active-null]]')), 503, 'gemini_model_mismatch');
        assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:active-wrong]]')), 503, 'gemini_model_mismatch');
        // An older gemini-web without activeMode: the "model" check still applies.
        assert.equal((await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:legacy]]'))).status, 200, `${model} legacy`);
        assertError(await chat(app, '/v1/chat/completions', chatBody(model, '[[fake:legacy-wrong-model]]')), 503, 'gemini_model_mismatch');
      }
      // Other providers have no such check.
      assert.equal((await chat(app, '/v1/chat/completions', chatBody('claude-opus', '[[fake:wrong-model]]'))).status, 200);
    } finally {
      await app.close();
    }
    // The spec's case with an injected runner: model "carbon", activeMode null.
    const nullActive = await launch({}, { run: okRun({ model: 'carbon', activeMode: null }) });
    try {
      assertError(await chat(nullActive, '/v1/chat/completions', chatBody('gemini-carbon')), 503, 'gemini_model_mismatch');
    } finally {
      await nullActive.close();
    }
    const goodActive = await launch({}, { run: okRun({ model: 'default', activeMode: 'Gemini 4 Carbon' }) });
    try {
      assert.equal((await goodActive.post('/v1/chat/completions', chatBody('gemini-carbon'))).status, 200);
    } finally {
      await goodActive.close();
    }
    const noModel = await launch({}, {
      run: async () => ({ code: 0, signal: null, stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null, stdout: JSON.stringify({ response: 'ok' }) }),
    });
    try {
      assertError(await chat(noModel, '/v1/chat/completions', chatBody('gemini-neon')), 503, 'gemini_model_mismatch');
    } finally {
      await noModel.close();
    }
  });

  test('caps are off by default', async () => {
    const run = okRun({ usage: { prompt_tokens: 3, completion_tokens: 4 } });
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

const readdirNames = (dir) => readdirSync(dir).sort();

describe('units', () => {
  test('parseCaps', () => {
    assert.deepEqual([...parseCaps('')], []);
    assert.deepEqual([...parseCaps(undefined)], []);
    assert.deepEqual(
      [...parseCaps('gemini-carbon=10/5h,Gemini-Neon=30/30m, claude-opus=1/1d,codex-astra=2/45s')],
      [
        ['gemini-carbon', { limit: 10, windowMs: 18_000_000 }],
        ['gemini-neon', { limit: 30, windowMs: 1_800_000 }],
        ['claude-opus', { limit: 1, windowMs: 86_400_000 }],
        ['codex-astra', { limit: 2, windowMs: 45_000 }],
      ],
    );
    assert.throws(() => parseCaps('gemini-carbon=ten/5h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon'), /Invalid BRIDGE_CAPS/);
  });

  test('parseCaps rejects doubtful entries', () => {
    assert.throws(() => parseCaps('gemini-carbn=10/5h'), /unknown model "gemini-carbn"/);
    assert.throws(() => parseCaps('high=10/5h'), /unknown model/);
    assert.throws(() => parseCaps('gemini-carbon=10/0s'), /window must be greater than zero/);
    assert.throws(() => parseCaps('gemini-carbon=10/-5h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon=1/1h,Gemini-Carbon=2/1h'), /more than once/);
    assert.throws(() => parseCaps('gemini-carbon=1.5/1h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon=1/1.5h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon=1e3/1h'), /Invalid BRIDGE_CAPS/);
    assert.throws(() => parseCaps('gemini-carbon=99999999999999999999/1h'), /count is too large/);
    assert.throws(() => parseCaps('gemini-carbon=1/99999999999999d'), /window is too large/);
    assert.deepEqual([...parseCaps('gemini-carbon=0/1h')], [['gemini-carbon', { limit: 0, windowMs: 3_600_000 }]]);
  });

  test('an invalid BRIDGE_CAPS stops the server at startup with a clear message', async () => {
    assert.throws(() => createApp({ env: { BRIDGE_CAPS: 'nope=1/1h' }, log: () => {} }), /Invalid BRIDGE_CAPS entry "nope=1\/1h"/);
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, BRIDGE_PORT: '0', BRIDGE_CAPS: 'gemini-carbon=5/0h', BRIDGE_CAPS_STATE: path.join(TMP, 'never.json') },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [code] = await new Promise((resolve) => child.on('close', (...result) => resolve(result)));
    assert.equal(code, 1);
    assert.match(stderr, /Invalid BRIDGE_CAPS entry "gemini-carbon=5\/0h": the window must be greater than zero/);
  });

  test('Caps persistence: atomic private state file, reloaded without expired entries', () => {
    const dir = path.join(TMP, 'state', 'nested');
    const stateFile = path.join(dir, 'caps.json');
    let clock = 1_000_000;
    const now = () => clock;
    const spec = 'gemini-carbon=2/1h,gemini-neon=1/1m';
    const first = new Caps(spec, { now, stateFile });
    assert.equal(first.tryAcquire('gemini-carbon'), true);
    assert.equal(first.tryAcquire('gemini-neon'), true);
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirNames(dir), ['caps.json'], 'no temporary file is left behind');

    clock += 61_000; // the neon entry has expired, the carbon entry has not
    const second = new Caps(spec, { now, stateFile });
    assert.equal(second.tryAcquire('gemini-neon'), true);
    assert.equal(second.tryAcquire('gemini-carbon'), true);
    assert.equal(second.tryAcquire('gemini-carbon'), false);
    assert.equal(new Caps(spec, { now, stateFile }).available('gemini-carbon'), false);
  });

  test('Caps persistence tolerates a missing or corrupt state file', () => {
    for (const [name, content] of [['missing.json', null], ['corrupt.json', '{"hits": {"gemini-carbon": [1,'], ['odd.json', '{"hits": {"gemini-carbon": "x", "gemini-neon": [null, "a", 1e99]}}'], ['array.json', '[]']]) {
      const stateFile = path.join(TMP, name);
      if (content !== null) writeFileSync(stateFile, content);
      const caps = new Caps('gemini-carbon=1/1h,gemini-neon=1/1h', { now: () => 5_000_000, stateFile });
      assert.equal(caps.tryAcquire('gemini-carbon'), true, name);
      assert.equal(caps.tryAcquire('gemini-neon'), true, name);
      assert.equal(caps.tryAcquire('gemini-carbon'), false, name);
      assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).hits, { 'gemini-carbon': [5_000_000], 'gemini-neon': [5_000_000] });
    }
  });

  test('Limiter: bounded queue, and aborted queued tasks are dropped at once', async () => {
    const limiter = new Limiter(1, 2);
    let release;
    const running = limiter.run(() => new Promise((resolve) => (release = resolve)));
    const abort = new AbortController();
    let ranAborted = false;
    const queuedAborted = limiter.run(() => (ranAborted = true), abort.signal);
    const queued = limiter.run(() => 'second');
    await assert.rejects(limiter.run(() => 'third'), QueueFullError);
    abort.abort();
    await assert.rejects(queuedAborted, /aborted/);
    assert.equal(limiter.queue.length, 1, 'the aborted entry has left the queue');
    const refill = limiter.run(() => 'refill'); // its place is free again
    release('first');
    assert.deepEqual(await Promise.all([running, queued, refill]), ['first', 'second', 'refill']);
    assert.equal(ranAborted, false);
  });

  test('geminiReportedMode prefers activeMode, even when it is null', () => {
    assert.equal(geminiReportedMode({ model: 'carbon', activeMode: 'Gemini 4 Neon' }), 'Gemini 4 Neon');
    assert.equal(geminiReportedMode({ model: 'carbon', activeMode: null }), null);
    assert.equal(geminiReportedMode({ model: 'carbon' }), 'carbon');
    assert.equal(geminiReportedMode({}), undefined);
  });

  test('portEnv accepts 0 and rejects anything that is not a port', () => {
    assert.equal(portEnv(undefined, 18780), 18780);
    assert.equal(portEnv('', 18780), 18780);
    assert.equal(portEnv('0', 18780), 0);
    assert.equal(portEnv('8080', 18780), 8080);
    for (const bad of ['abc', '-1', '65536', '80.5', ' 80']) assert.throws(() => portEnv(bad, 18780), /Invalid BRIDGE_PORT/);
  });

  test('geminiModeMatches', () => {
    for (const [tier, labels] of Object.entries({
      carbon: ['carbon', 'Gemini 4 Carbon', 'Pro', 'pro'],
      neon: ['neon', 'Gemini 4 Neon', 'Thinking'],
      hydrogen: ['hydrogen', 'Gemini 4 Hydrogen', 'Fast'],
    })) {
      for (const label of labels) assert.equal(geminiModeMatches(tier, label), true, `${tier} ${label}`);
    }
    for (const [tier, label] of [['carbon', 'Gemini 4 Neon'], ['neon', 'Pro'], ['hydrogen', 'Auto'], ['carbon', 'default'], ['carbon', undefined], ['carbon', null], ['neon', 'profile']]) {
      assert.equal(geminiModeMatches(tier, label), false, `${tier} ${label}`);
    }
  });

  test('Caps sliding window', () => {
    let clock = 0;
    const m = 'gemini-neon';
    const caps = new Caps(`${m}=2/1m`, { now: () => clock });
    assert.equal(caps.tryAcquire(m), true);
    clock = 30_000;
    assert.equal(caps.available(m), true);
    assert.equal(caps.tryAcquire(m), true);
    assert.equal(caps.available(m), false);
    assert.equal(caps.tryAcquire(m), false);
    clock = 60_000; // exactly one window after the first hit: it has left the window
    assert.equal(caps.tryAcquire(m), true);
    assert.equal(caps.tryAcquire(m), false);
    assert.equal(caps.tryAcquire('claude-opus'), true);
    const blocked = new Caps(`${m}=0/1m`, { now: () => clock });
    assert.equal(blocked.tryAcquire(m), false);
  });

  test('grokModelMatches', () => {
    for (const [cliModel, label] of [['Expert', 'Expert'], ['Expert', 'expert'], ['Fast', 'Grok 4 Fast'], ['Fast', 'Fast']]) {
      assert.equal(grokModelMatches(cliModel, label), true, `${cliModel} ${label}`);
    }
    for (const [cliModel, label] of [['Expert', 'Fast'], ['Fast', 'Auto'], ['Expert', 'default'], ['Expert', null], ['Expert', undefined], ['Expert', 7]]) {
      assert.equal(grokModelMatches(cliModel, label), false, `${cliModel} ${label}`);
    }
  });

  test('resolveModel', () => {
    assert.equal(resolveModel('GROK-web-Expert'), 'grok-web-expert');
    assert.equal(resolveModel(undefined, 'grok'), 'grok-web-expert');
    assert.equal(resolveModel('low', 'grok'), 'grok-web-fast');
    assert.equal(resolveModel('medium', 'grok'), 'grok-web-expert');
    assert.equal(resolveModel('grok-web-fast', 'grok'), 'grok-web-fast');
    assert.throws(() => resolveModel('grok-web-fast', 'codex'), (e) => e.status === 400 && e.code === 'model_provider_mismatch');
    assert.throws(() => resolveModel('grok', 'grok'), (e) => e.status === 404 && e.code === 'model_not_found');
    assert.equal(resolveModel('CLAUDE-Fable'), 'claude-fable');
    assert.equal(resolveModel('Claude-Fable-5-2'), 'claude-fable-5-2');
    assert.equal(resolveModel('claude-fable-5-2', 'claude'), 'claude-fable-5-2');
    assert.throws(() => resolveModel('claude-fable-5-2', 'gemini'), (e) => e.status === 400 && e.code === 'model_provider_mismatch');
    // super-high is a gateway tier, not a bridge alias.
    assert.throws(() => resolveModel('super-high'), (e) => e.status === 404 && e.code === 'model_not_found');
    assert.deepEqual([...parseCaps('claude-fable-5-2=5/5h')], [['claude-fable-5-2', { limit: 5, windowMs: 18_000_000 }]]);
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
