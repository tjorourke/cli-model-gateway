// Claude profiles and the zero-token usage gate. The claude binary is the fake in
// fixtures/fake-cli.js; JSON files in each profile's config directory steer it.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { complete } from '../src/cli.js';
import { Profiles, USAGE_ARGS, expandHome, parseProfiles, parseUsage } from '../src/profiles.js';
import { createApp } from '../src/server.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-cli.js', import.meta.url));
const TMP = mkdtempSync(path.join(tmpdir(), 'cli-openai-bridge-profiles-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
const HOME = path.join(TMP, 'home');
mkdirSync(HOME);

let counter = 0;
const scratch = (label) => {
  const dir = path.join(TMP, `${label}-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A config directory for the fake claude, with an optional fake-usage.json. */
function configDir(usage) {
  const dir = scratch('config');
  if (usage) writeFileSync(path.join(dir, 'fake-usage.json'), JSON.stringify(usage));
  return dir;
}
const pollCount = (dir) => {
  const file = path.join(dir, 'fake-polls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
};

function profilesFile(content) {
  const file = path.join(scratch('profiles'), 'claude-profiles.json');
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

async function launch({ file, env = {}, now, run, poll } = {}) {
  const logs = [];
  const app = createApp({
    env: {
      GEMINI_WEB_BIN: FAKE, CLAUDE_BIN: FAKE, CODEX_BIN: FAKE, GROK_WEB_BIN: FAKE,
      BRIDGE_CAPS_STATE: path.join(scratch('caps'), 'caps.json'),
      CLAUDE_PROFILES_FILE: file ?? path.join(TMP, 'missing-profiles.json'),
      HOME,
      ...env,
    },
    log: (line) => logs.push(line),
    ...(now ? { now } : {}),
    ...(run ? { run } : {}),
    ...(poll ? { poll } : {}),
  });
  const { server } = app;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body, signal) => {
    const res = await fetch(base + url, {
      method,
      signal,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    const info = res.status === 200 && json.choices ? JSON.parse(json.choices[0].message.content) : undefined;
    return { status: res.status, json, info };
  };
  return {
    app,
    logs,
    close: () => new Promise((resolve) => server.close(resolve)),
    get: (url) => request('GET', url),
    chat: (url, content = 'Hello', model, signal) =>
      request('POST', url, { ...(model ? { model } : {}), messages: [{ role: 'user', content }] }, signal),
    status: async () => (await request('GET', '/claude/profiles/status')).json.profiles,
  };
}

const assertError = (result, status, code) => {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.equal(result.json.error.code, code);
};

const INHERITED_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR ?? null;
const JSON_ARGS = ['-p', '--model', 'sonnet', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config'];
const STREAM_ARGS = [
  '-p', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence', '--strict-mcp-config',
];

describe('profile file parsing', () => {
  test('expandHome expands only a leading ~', () => {
    assert.equal(expandHome('~', '/h'), '/h');
    assert.equal(expandHome('~/.claude-secondary', '/h'), '/h/.claude-secondary');
    assert.equal(expandHome('/abs/~/x', '/h'), '/abs/~/x');
    assert.equal(expandHome('~other/x', '/h'), '~other/x');
  });

  test('the example file parses, with ~ expanded and gate defaults applied', () => {
    const example = JSON.parse(readFileSync(new URL('../../claude-profiles.example.json', import.meta.url), 'utf8'));
    const list = parseProfiles(example, '/h');
    assert.deepEqual(list, [
      { name: 'primary', configDir: '/h/.claude', gated: false, maxUsagePct: null, blockOverage: false, pollIntervalSec: 600, implicit: false },
      { name: 'secondary', configDir: '/h/.claude-secondary', gated: true, maxUsagePct: 85, blockOverage: true, pollIntervalSec: 600, implicit: false },
    ]);
    const [gated] = parseProfiles({ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: 50 }] }, '/h');
    assert.equal(gated.blockOverage, true, 'blockOverage defaults to true when maxUsagePct is set');
    assert.equal(gated.pollIntervalSec, 600);
  });

  test('invalid files are refused with a reason', () => {
    const bad = [
      [null, /object/],
      [{ profiles: [] }, /non-empty/],
      [{ profiles: {} }, /non-empty/],
      [{ profiles: [{ name: 'a', configDir: '/x' }], extra: 1 }, /unknown top-level key/],
      [{ profiles: ['a'] }, /must be an object/],
      [{ profiles: [{ name: 'A', configDir: '/x' }] }, /name must match/],
      [{ profiles: [{ name: '-a', configDir: '/x' }] }, /name must match/],
      [{ profiles: [{ name: 'a b', configDir: '/x' }] }, /name must match/],
      [{ profiles: [{ configDir: '/x' }] }, /name must match/],
      [{ profiles: [{ name: 'profiles', configDir: '/x' }] }, /reserved/],
      [{ profiles: [{ name: 'a', configDir: '/x' }, { name: 'a', configDir: '/y' }] }, /used twice/],
      [{ profiles: [{ name: 'a' }] }, /configDir/],
      [{ profiles: [{ name: 'a', configDir: 3 }] }, /configDir/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: 101 }] }, /maxUsagePct/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: -1 }] }, /maxUsagePct/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: '85' }] }, /maxUsagePct/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: 85, blockOverage: 'yes' }] }, /blockOverage/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: 85, pollIntervalSec: 0 }] }, /pollIntervalSec/],
      [{ profiles: [{ name: 'a', configDir: '/x', blockOverage: true }] }, /need maxUsagePct/],
      [{ profiles: [{ name: 'a', configDir: '/x', maxUsagePercent: 85 }] }, /unknown key "maxUsagePercent"/],
    ];
    for (const [data, message] of bad) assert.throws(() => parseProfiles(data, '/h'), message, JSON.stringify(data));
  });

  test('parseUsage accepts only the expected get_usage shape', () => {
    const good = {
      session: { total_cost_usd: 0 }, rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 44 }, seven_day: { utilization: 6 }, extra_usage: { is_enabled: true } },
    };
    assert.deepEqual(parseUsage(good), { fiveHourPct: 44, sevenDayPct: 6, extraUsageEnabled: true });
    assert.equal(parseUsage({ ...good, rate_limits_available: false }), null);
    assert.equal(parseUsage({ ...good, rate_limits_available: 'true' }), null);
    assert.equal(parseUsage({ ...good, rate_limits: { five_hour: { utilization: 44 } } }), null);
    assert.equal(parseUsage({ ...good, rate_limits: { five_hour: { utilization: '44' }, seven_day: { utilization: 6 } } }), null);
    assert.equal(parseUsage(null), null);
    assert.equal(parseUsage({ rate_limits_available: true }), null);
  });
});

describe('profiles without a profiles file', () => {
  test('a single ungated "primary", run exactly as before', async () => {
    const bridge = await launch();
    try {
      for (const url of ['/claude/v1/chat/completions', '/claude/primary/v1/chat/completions']) {
        const result = await bridge.chat(url);
        assert.equal(result.status, 200);
        assert.deepEqual(result.info.args, JSON_ARGS);
        assert.equal(result.info.configDir, INHERITED_CONFIG_DIR, 'the environment is inherited unchanged');
      }
      const direct = await bridge.chat('/v1/chat/completions', 'Hello', 'claude-sonnet');
      assert.equal(direct.status, 200);
      assert.deepEqual(direct.info.args, JSON_ARGS);
      assert.equal((await bridge.get('/claude/primary/v1/models')).status, 200);
      assert.deepEqual(await bridge.status(), [{
        name: 'primary', gated: false, maxUsagePct: null, open: true, reason: null, detail: null,
        fiveHourPct: null, sevenDayPct: null, overage: null, lastPolledAt: null, lastPollOk: null, lastGoodReadingAt: null,
      }]);
      assertError(await bridge.chat('/claude/secondary/v1/chat/completions'), 503, 'claude_profile_not_configured');
      assertError(await bridge.get('/claude/secondary/v1/models'), 503, 'claude_profile_not_configured');
      assert.deepEqual(bridge.logs.filter((line) => /profiles/.test(line) && !/ GET | POST /.test(line)), []);
    } finally {
      await bridge.close();
    }
  });
});

describe('configured profiles', () => {
  test('CLAUDE_CONFIG_DIR per profile, aliases to the first, unknown profile is 503', async () => {
    const first = configDir();
    const second = configDir();
    const file = profilesFile({ profiles: [{ name: 'first', configDir: first }, { name: 'second-acct', configDir: second }] });
    const bridge = await launch({ file });
    try {
      const named = await bridge.chat('/claude/second-acct/v1/chat/completions');
      assert.equal(named.status, 200);
      assert.equal(named.info.configDir, second);
      assert.deepEqual(named.info.args, JSON_ARGS, 'ungated profiles keep --output-format json');
      assert.equal((await bridge.chat('/claude/first/v1/chat/completions')).info.configDir, first);
      assert.equal((await bridge.chat('/claude/v1/chat/completions')).info.configDir, first);
      assert.equal((await bridge.chat('/v1/chat/completions', 'Hello', 'claude-opus')).info.configDir, first);
      const models = await bridge.get('/claude/second-acct/v1/models');
      assert.deepEqual(models.json.data.map((m) => m.id), ['claude-opus', 'claude-sonnet', 'claude-fable', 'claude-fable-5-2']);
      assertError(await bridge.chat('/claude/nobody/v1/chat/completions'), 503, 'claude_profile_not_configured');
      assertError(await bridge.chat('/claude/primary/v1/chat/completions'), 503, 'claude_profile_not_configured');
      // Other providers are untouched by profiles.
      assert.equal((await bridge.chat('/gemini/v1/chat/completions')).status, 200);
      assert.equal((await bridge.chat('/codex/v1/chat/completions')).info.configDir, INHERITED_CONFIG_DIR);
      assert.equal(pollCount(first) + pollCount(second), 0, 'ungated profiles are never polled');
    } finally {
      await bridge.close();
    }
  });

  test('claude-fable-5-2 runs claude --model claude-fable-5-2 on every Claude path, in that profile', async () => {
    const first = configDir();
    const second = configDir();
    const file = profilesFile({ profiles: [{ name: 'primary', configDir: first }, { name: 'secondary', configDir: second }] });
    const bridge = await launch({ file });
    const args = JSON_ARGS.map((arg) => (arg === 'sonnet' ? 'claude-fable-5-2' : arg));
    try {
      for (const [url, dir] of [
        ['/claude/primary/v1/chat/completions', first],
        ['/claude/secondary/v1/chat/completions', second],
        ['/claude/v1/chat/completions', first],
        ['/v1/chat/completions', first],
      ]) {
        const result = await bridge.chat(url, 'Hello', 'claude-fable-5-2');
        assert.equal(result.status, 200, url);
        assert.equal(result.json.model, 'claude-fable-5-2');
        assert.deepEqual(result.info.args, args, url);
        assert.equal(result.info.configDir, dir, url);
      }
      // The older claude-fable entry still passes the "fable" alias.
      const alias = await bridge.chat('/claude/secondary/v1/chat/completions', 'Hello', 'claude-fable');
      assert.deepEqual(alias.info.args, JSON_ARGS.map((arg) => (arg === 'sonnet' ? 'fable' : arg)));
      for (const profile of ['primary', 'secondary']) {
        const models = await bridge.get(`/claude/${profile}/v1/models`);
        assert.ok(models.json.data.map((m) => m.id).includes('claude-fable-5-2'), profile);
      }
      // It is a Claude model only.
      assertError(await bridge.chat('/codex/v1/chat/completions', 'Hello', 'claude-fable-5-2'), 400, 'model_provider_mismatch');
    } finally {
      await bridge.close();
    }
  });

  test('a gated profile keeps its gate for claude-fable-5-2', async () => {
    const open = configDir({ five: 44, seven: 6 });
    const closed = configDir({ five: 90, seven: 6 });
    const file = profilesFile({ profiles: [{ name: 'primary', configDir: closed, maxUsagePct: 85 }, { name: 'secondary', configDir: open, maxUsagePct: 85 }] });
    const bridge = await launch({ file });
    try {
      const result = await bridge.chat('/claude/secondary/v1/chat/completions', 'Hello', 'claude-fable-5-2');
      assert.equal(result.status, 200);
      assert.deepEqual(result.info.args, STREAM_ARGS.map((arg) => (arg === 'sonnet' ? 'claude-fable-5-2' : arg)));
      assert.equal(result.info.configDir, open);
      // A closed gate answers 503, which is what moves super-high on to its next target.
      assertError(await bridge.chat('/claude/primary/v1/chat/completions', 'Hello', 'claude-fable-5-2'), 503, 'claude_profile_gated');
    } finally {
      await bridge.close();
    }
  });

  test('~ is expanded against HOME, and the default ~/.claude runs without CLAUDE_CONFIG_DIR', async () => {
    const file = profilesFile({ profiles: [{ name: 'primary', configDir: '~/.claude' }, { name: 'secondary', configDir: '~/.claude-secondary' }] });
    const bridge = await launch({ file });
    try {
      assert.equal((await bridge.chat('/claude/secondary/v1/chat/completions')).info.configDir, path.join(HOME, '.claude-secondary'));
      assert.equal((await bridge.chat('/claude/primary/v1/chat/completions')).info.configDir, null);
    } finally {
      await bridge.close();
    }
  });

  test('an invalid file closes every Claude route (fail closed), and a fixed file is picked up without a restart', async () => {
    const file = profilesFile('{"profiles": [ not json');
    const bridge = await launch({ file });
    try {
      for (const result of [
        await bridge.chat('/claude/v1/chat/completions'),
        await bridge.chat('/claude/primary/v1/chat/completions'),
        await bridge.chat('/v1/chat/completions', 'Hello', 'claude-sonnet'),
        await bridge.get('/claude/v1/models'),
        await bridge.get('/claude/profiles/status'),
      ]) {
        assertError(result, 503, 'claude_profiles_invalid');
      }
      assert.equal((await bridge.chat('/gemini/v1/chat/completions')).status, 200);
      const lines = bridge.logs.filter((line) => line.includes('invalid'));
      assert.equal(lines.length, 1, 'logged once');
      assert.doesNotMatch(lines[0], /not json/, 'the file contents are not logged');

      const dir = configDir();
      writeFileSync(file, JSON.stringify({ profiles: [{ name: 'fixed', configDir: dir }] }));
      const result = await bridge.chat('/claude/v1/chat/completions');
      assert.equal(result.status, 200);
      assert.equal(result.info.configDir, dir);
    } finally {
      await bridge.close();
    }
  });

  test('a schema error in the file is also fail closed', async () => {
    const file = profilesFile({ profiles: [{ name: 'a', configDir: '/x', maxUsagePercent: 85 }] });
    const bridge = await launch({ file });
    try {
      assertError(await bridge.chat('/claude/a/v1/chat/completions'), 503, 'claude_profiles_invalid');
      assert.ok(bridge.logs.some((line) => line.includes('unknown key "maxUsagePercent"')));
    } finally {
      await bridge.close();
    }
  });
});

describe('usage gate', () => {
  test('every poll outcome maps to open or closed', async () => {
    const cases = {
      under: { usage: { five: 44, seven: 6, extra: true }, code: null },
      'five-at-cap': { usage: { five: 85, seven: 6 }, code: 'claude_profile_gated' },
      'seven-over': { usage: { five: 10, seven: 90 }, code: 'claude_profile_gated' },
      'not-available': { usage: { available: false }, code: 'claude_usage_unavailable' },
      'seven-missing': { usage: { omitSeven: true }, code: 'claude_usage_unavailable' },
      'request-error': { usage: { mode: 'error' }, code: 'claude_usage_unavailable' },
      unparseable: { usage: { mode: 'badjson' }, code: 'claude_usage_unavailable' },
      crashed: { usage: { mode: 'exit' }, code: 'claude_usage_unavailable' },
      'timed-out': { usage: { mode: 'hang' }, code: 'claude_usage_unavailable' },
    };
    const dirs = {};
    const profiles = Object.entries(cases).map(([name, { usage }]) => {
      dirs[name] = configDir(usage);
      return { name, configDir: dirs[name], maxUsagePct: 85 };
    });
    const started = Date.now();
    const bridge = await launch({ file: profilesFile({ profiles }), env: { CLAUDE_USAGE_TIMEOUT_MS: '1500' } });
    try {
      const results = await Promise.all(Object.keys(cases).map((name) => bridge.chat(`/claude/${name}/v1/chat/completions`)));
      assert.ok(Date.now() - started < 15_000, 'a lingering CLI is stopped once it has answered');
      for (const [index, [name, { code }]] of Object.entries(cases).entries()) {
        const result = results[index];
        if (code === null) {
          assert.equal(result.status, 200, name);
          assert.equal(result.info.configDir, dirs[name]);
          assert.deepEqual(result.info.args, STREAM_ARGS, 'gated profiles run with stream-json');
        } else {
          assertError(result, 503, code);
        }
        assert.equal(pollCount(dirs[name]), 1, `${name}: one poll (startup and the first request share it)`);
      }
      const polled = JSON.parse(readFileSync(path.join(dirs.under, 'fake-polls.log'), 'utf8').split('\n')[0]);
      assert.deepEqual(polled.args, USAGE_ARGS);

      const status = Object.fromEntries((await bridge.status()).map((entry) => [entry.name, entry]));
      assert.deepEqual(Object.keys(status.under).sort(), [
        'detail', 'fiveHourPct', 'gated', 'lastGoodReadingAt', 'lastPollOk', 'lastPolledAt', 'maxUsagePct', 'name', 'open', 'overage', 'reason', 'sevenDayPct',
      ]);
      assert.equal(status.under.open, true);
      assert.equal(status.under.gated, true);
      assert.equal(status.under.fiveHourPct, 44);
      assert.equal(status.under.sevenDayPct, 6);
      assert.deepEqual(status.under.overage, { blocked: true, extraUsageEnabled: true, inUse: false });
      assert.equal(status.under.lastPollOk, true);
      assert.ok(Date.parse(status.under.lastPolledAt) >= started);
      assert.equal(status['five-at-cap'].reason, 'claude_profile_gated');
      assert.match(status['five-at-cap'].detail, /five-hour usage 85% >= 85%/);
      assert.match(status['seven-over'].detail, /seven-day usage 90% >= 85%/);
      assert.equal(status['timed-out'].lastPollOk, false);
      assert.match(status['timed-out'].detail, /timeout/);
      assert.equal(status.unparseable.open, false);
      // The status never contains paths.
      assert.doesNotMatch(JSON.stringify(status), new RegExp(TMP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    } finally {
      await bridge.close();
    }
  });

  test('concurrent first requests share one poll', async () => {
    const dir = configDir({ five: 1, seven: 1, delayMs: 300 });
    const bridge = await launch({ file: profilesFile({ profiles: [{ name: 'busy', configDir: dir, maxUsagePct: 50 }] }) });
    try {
      const results = await Promise.all([1, 2, 3].map(() => bridge.chat('/claude/busy/v1/chat/completions')));
      for (const result of results) assert.equal(result.status, 200);
      assert.equal(pollCount(dir), 1);
    } finally {
      await bridge.close();
    }
  });

  test('a reading older than max(3 x pollIntervalSec, 1800 s) closes the profile', async () => {
    let clock = Date.now();
    const dir = configDir({ five: 10, seven: 10 });
    const file = profilesFile({ profiles: [{ name: 'fast-poll', configDir: dir, maxUsagePct: 80, pollIntervalSec: 900 }] });
    const bridge = await launch({ file, now: () => clock });
    try {
      assert.equal((await bridge.chat('/claude/fast-poll/v1/chat/completions')).status, 200);
      clock += 2700 * 1000; // exactly 3 x 900 s: still fresh
      assert.equal((await bridge.chat('/claude/fast-poll/v1/chat/completions')).status, 200);
      clock += 1000;
      const stale = await bridge.chat('/claude/fast-poll/v1/chat/completions');
      assertError(stale, 503, 'claude_usage_unavailable');
      assert.match(stale.json.error.message, /stale/);
      // A new poll makes it fresh again.
      const state = bridge.app.profiles.states.get('fast-poll');
      await bridge.app.profiles.startPoll(state);
      assert.equal((await bridge.chat('/claude/fast-poll/v1/chat/completions')).status, 200);
    } finally {
      await bridge.close();
    }
  });

  test('the minimum staleness window is 1800 s', async () => {
    let clock = Date.now();
    const dir = configDir({ five: 10, seven: 10 });
    const file = profilesFile({ profiles: [{ name: 'p', configDir: dir, maxUsagePct: 80, pollIntervalSec: 60 }] });
    const bridge = await launch({ file, now: () => clock });
    try {
      assert.equal((await bridge.chat('/claude/p/v1/chat/completions')).status, 200);
      clock += 1800 * 1000;
      assert.equal((await bridge.chat('/claude/p/v1/chat/completions')).status, 200);
      clock += 1000;
      assertError(await bridge.chat('/claude/p/v1/chat/completions'), 503, 'claude_usage_unavailable');
    } finally {
      await bridge.close();
    }
  });

  test('live overage use trips the gate until a later poll shows usage under the cap', async () => {
    let clock = Date.now();
    const dir = configDir({ five: 30, seven: 10 });
    const file = profilesFile({ profiles: [{ name: 'over', configDir: dir, maxUsagePct: 85 }] });
    const bridge = await launch({ file, now: () => clock });
    try {
      // The request that reports overage still gets its answer.
      assert.equal((await bridge.chat('/claude/over/v1/chat/completions', '[[fake:claude-overage]]')).status, 200);
      const blocked = await bridge.chat('/claude/over/v1/chat/completions');
      assertError(blocked, 503, 'claude_profile_gated');
      assert.match(blocked.json.error.message, /overage/);
      const [entry] = await bridge.status();
      assert.equal(entry.open, false);
      assert.equal(entry.overage.inUse, true);
      assert.ok(bridge.logs.some((line) => /claude profile over closed \(claude_profile_gated/.test(line)));

      // A poll still over the cap keeps it closed; one under the cap reopens it.
      const state = bridge.app.profiles.states.get('over');
      writeFileSync(path.join(dir, 'fake-usage.json'), JSON.stringify({ five: 95, seven: 10 }));
      clock += 1000;
      await bridge.app.profiles.startPoll(state);
      assertError(await bridge.chat('/claude/over/v1/chat/completions'), 503, 'claude_profile_gated');
      writeFileSync(path.join(dir, 'fake-usage.json'), JSON.stringify({ five: 20, seven: 10 }));
      clock += 1000;
      await bridge.app.profiles.startPoll(state);
      assert.equal((await bridge.chat('/claude/over/v1/chat/completions')).status, 200);
      assert.equal((await bridge.status())[0].overage.inUse, false);
    } finally {
      await bridge.close();
    }
  });

  test('blockOverage false ignores live overage use; isUsingOverage false never trips', async () => {
    const lax = configDir({ five: 30, seven: 10 });
    const strict = configDir({ five: 30, seven: 10 });
    const file = profilesFile({
      profiles: [
        { name: 'lax', configDir: lax, maxUsagePct: 85, blockOverage: false },
        { name: 'strict', configDir: strict, maxUsagePct: 85 },
      ],
    });
    const bridge = await launch({ file });
    try {
      assert.equal((await bridge.chat('/claude/lax/v1/chat/completions', '[[fake:claude-overage]]')).status, 200);
      assert.equal((await bridge.chat('/claude/lax/v1/chat/completions')).status, 200);
      // The default fake event reports isUsingOverage: false.
      assert.equal((await bridge.chat('/claude/strict/v1/chat/completions')).status, 200);
      assert.equal((await bridge.chat('/claude/strict/v1/chat/completions')).status, 200);
    } finally {
      await bridge.close();
    }
  });

  test('ungated profiles are never blocked or polled, whatever the usage', async () => {
    const dir = configDir({ five: 100, seven: 100, available: false });
    const bridge = await launch({ file: profilesFile({ profiles: [{ name: 'free', configDir: dir }] }) });
    try {
      assert.equal((await bridge.chat('/claude/free/v1/chat/completions', '[[fake:claude-overage]]')).status, 200);
      assert.equal((await bridge.chat('/claude/free/v1/chat/completions')).status, 200);
      assert.equal(pollCount(dir), 0);
      assert.equal((await bridge.status())[0].open, true);
    } finally {
      await bridge.close();
    }
  });

  test('the gate also applies to the /claude/v1 alias and to claude models on /v1', async () => {
    const dir = configDir({ five: 99, seven: 10 });
    const bridge = await launch({ file: profilesFile({ profiles: [{ name: 'main', configDir: dir, maxUsagePct: 85 }] }) });
    try {
      assertError(await bridge.chat('/claude/v1/chat/completions'), 503, 'claude_profile_gated');
      assertError(await bridge.chat('/v1/chat/completions', 'Hello', 'claude-opus'), 503, 'claude_profile_gated');
      assert.equal((await bridge.get('/claude/main/v1/models')).status, 200, 'the model list is not gated');
    } finally {
      await bridge.close();
    }
  });

  test('a failed poll is retried by the timer and a later good poll reopens the profile', async () => {
    const dir = configDir({ mode: 'exit' });
    const bridge = await launch({ file: profilesFile({ profiles: [{ name: 'flaky', configDir: dir, maxUsagePct: 85 }] }) });
    try {
      assertError(await bridge.chat('/claude/flaky/v1/chat/completions'), 503, 'claude_usage_unavailable');
      const state = bridge.app.profiles.states.get('flaky');
      assert.ok(state.timer, 'a retry is scheduled');
      writeFileSync(path.join(dir, 'fake-usage.json'), JSON.stringify({ five: 10, seven: 10 }));
      await bridge.app.profiles.startPoll(state);
      assert.equal((await bridge.chat('/claude/flaky/v1/chat/completions')).status, 200);
    } finally {
      await bridge.close();
    }
  });
});

// Fail-closed follow-ups: filesystem errors, profiles changing while a request waits,
// overage seen by a run that then failed, and clients that leave during the first poll.
describe('fail closed while waiting and on errors', () => {
  const quietProfiles = (file, poll = async () => ({ ok: true, reading: { fiveHourPct: 10, sevenDayPct: 10, extraUsageEnabled: false } })) => {
    const logs = [];
    const profiles = new Profiles({ env: { CLAUDE_PROFILES_FILE: file, HOME }, log: (line) => logs.push(line), poll });
    profiles.stop();
    return { profiles, logs };
  };
  const throwsCode = (fn, code) => assert.throws(fn, (error) => error.status === 503 && error.code === code);
  const okRun = (calls) => async (opts) => {
    calls.push(opts);
    return { code: 0, signal: null, stdout: JSON.stringify({ type: 'result', is_error: false, result: '{}', usage: {} }), stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null };
  };
  const waitFor = async (predicate, what) => {
    for (let i = 0; i < 200; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${what}`);
  };

  test('a profiles file that cannot be stat-ed (EACCES) is invalid, not missing; ENOTDIR still means missing', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root ignores directory permissions');
      return;
    }
    const dir = scratch('locked');
    const file = path.join(dir, 'claude-profiles.json');
    writeFileSync(file, JSON.stringify({ profiles: [{ name: 'a', configDir: '/x', maxUsagePct: 50 }] }));
    chmodSync(dir, 0o000);
    try {
      const { profiles, logs } = quietProfiles(file);
      throwsCode(() => profiles.resolve(undefined), 'claude_profiles_invalid');
      throwsCode(() => profiles.resolve('primary'), 'claude_profiles_invalid');
      assert.equal(profiles.status(), null);
      assert.ok(logs.some((line) => /cannot be checked \(EACCES\)/.test(line)));
      // Readable again: the file is loaded.
      chmodSync(dir, 0o755);
      assert.equal(profiles.resolve(undefined).name, 'a');
    } finally {
      chmodSync(dir, 0o755);
    }

    const notDir = path.join(profilesFile({ profiles: [] }), 'claude-profiles.json');
    const { profiles } = quietProfiles(notDir);
    const primary = profiles.resolve(undefined);
    assert.equal(primary.implicit, true, 'a path through a regular file is simply absent');
  });

  test('check() judges the profile as the file defines it now, never by the definition the request started with', () => {
    const first = configDir();
    const moved = configDir();
    const file = profilesFile({ profiles: [{ name: 'a', configDir: first }, { name: 'b', configDir: first }] });
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const { profiles } = quietProfiles(file, () => pending);
    const a = profiles.resolve('a');
    assert.equal(profiles.check(a).configDir, first);

    // Same name, different directory: the run must use the new one.
    writeFileSync(file, JSON.stringify({ profiles: [{ name: 'a', configDir: moved }, { name: 'b', configDir: first }] }));
    assert.equal(profiles.check(a).configDir, moved);

    // Now gated, with no reading yet: closed, although the request was admitted ungated.
    writeFileSync(file, JSON.stringify({ profiles: [{ name: 'a', configDir: moved, maxUsagePct: 80 }, { name: 'b', configDir: first }] }));
    throwsCode(() => profiles.check(a), 'claude_usage_unavailable');

    // Removed.
    writeFileSync(file, JSON.stringify({ profiles: [{ name: 'b', configDir: first }] }));
    throwsCode(() => profiles.check(a), 'claude_profile_not_configured');

    // The file broke.
    writeFileSync(file, '{"profiles": [ broken');
    throwsCode(() => profiles.check(a), 'claude_profiles_invalid');
    release({ ok: false, error: 'timeout' });
  });

  test('a queued request whose profile became gated and closed is never run', async () => {
    const dir = configDir();
    const file = profilesFile({ profiles: [{ name: 'p', configDir: dir }] });
    const calls = [];
    let releaseFirst;
    const held = new Promise((resolve) => { releaseFirst = resolve; });
    const ok = okRun(calls);
    const run = async (opts) => {
      if (calls.length === 0) {
        const result = ok(opts);
        await held;
        return result;
      }
      return ok(opts);
    };
    const poll = async () => ({ ok: true, reading: { fiveHourPct: 99, sevenDayPct: 10, extraUsageEnabled: false } });
    const bridge = await launch({ file, run, poll, env: { BRIDGE_MAX_CONCURRENT: '1' } });
    try {
      const first = bridge.chat('/claude/p/v1/chat/completions');
      await waitFor(() => calls.length === 1, 'the first run');
      const second = bridge.chat('/claude/p/v1/chat/completions');
      // Let the second request be admitted (ungated: at once) and queue behind the first.
      await new Promise((resolve) => setTimeout(resolve, 100));
      writeFileSync(file, JSON.stringify({ profiles: [{ name: 'p', configDir: dir, maxUsagePct: 85 }] }));
      // Make the gate decision deterministic: a reading over the cap is in place.
      bridge.app.profiles.refresh();
      await bridge.app.profiles.startPoll(bridge.app.profiles.states.get('p'));
      releaseFirst();
      assert.equal((await first).status, 200);
      assertError(await second, 503, 'claude_profile_gated');
      assert.equal(calls.length, 1, 'the queued request never reached the CLI');

      // Removed while queued: 503 claude_profile_not_configured.
      writeFileSync(file, JSON.stringify({ profiles: [{ name: 'q', configDir: dir }] }));
      assertError(await bridge.chat('/claude/p/v1/chat/completions'), 503, 'claude_profile_not_configured');
      assert.equal(calls.length, 1);
    } finally {
      await bridge.close();
    }
  });

  test('overage reported by a gated run that then timed out, was stopped or overflowed still trips the gate', async () => {
    const overage = { status: 'allowed', rateLimitType: 'five_hour', isUsingOverage: true };
    const stdout = [
      { type: 'system', subtype: 'init' },
      { type: 'rate_limit_event', rate_limit_info: overage },
      { type: 'assistant', message: { content: [] } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n{"type":"assis';
    const failed = (flag) => async () => ({
      code: null, signal: 'SIGTERM', stdout, stderr: '', timedOut: false, aborted: false, overflow: false, spawnError: null, [flag]: true,
    });
    for (const [flag, code] of [['timedOut', 'cli_timeout'], ['aborted', 'client_closed'], ['overflow', 'cli_output_too_large']]) {
      const seen = [];
      await assert.rejects(
        complete({ model: 'claude-sonnet', prompt: 'x', env: {}, timeoutMs: 1000, run: failed(flag), claude: { stream: true, onRateLimit: (info) => seen.push(info) } }),
        (error) => error.code === code,
      );
      assert.deepEqual(seen, [overage], flag);
    }
    // Ungated (json) runs and other providers are unchanged: nothing is reported.
    const seen = [];
    await assert.rejects(complete({ model: 'claude-sonnet', prompt: 'x', env: {}, timeoutMs: 1000, run: failed('timedOut'), claude: { onRateLimit: (info) => seen.push(info) } }));
    await assert.rejects(complete({ model: 'gemini-carbon', prompt: 'x', env: {}, timeoutMs: 1000, run: failed('timedOut'), claude: { stream: true, onRateLimit: (info) => seen.push(info) } }));
    assert.deepEqual(seen, []);

    // Through the bridge: the timed-out request fails, and the profile is closed afterwards.
    const file = profilesFile({ profiles: [{ name: 'g', configDir: configDir(), maxUsagePct: 85 }] });
    const poll = async () => ({ ok: true, reading: { fiveHourPct: 10, sevenDayPct: 10, extraUsageEnabled: false } });
    const bridge = await launch({ file, poll, run: failed('timedOut') });
    try {
      assertError(await bridge.chat('/claude/g/v1/chat/completions'), 503, 'cli_timeout');
      const blocked = await bridge.chat('/claude/g/v1/chat/completions');
      assertError(blocked, 503, 'claude_profile_gated');
      assert.match(blocked.json.error.message, /overage/);
    } finally {
      await bridge.close();
    }
  });

  test('a client that disconnects during the first usage poll never gets a CLI run', async () => {
    const file = profilesFile({ profiles: [{ name: 'slow', configDir: configDir(), maxUsagePct: 85 }] });
    let finishPoll;
    let polls = 0;
    const poll = () => {
      polls += 1;
      return new Promise((resolve) => { finishPoll = resolve; });
    };
    const calls = [];
    const bridge = await launch({ file, poll, run: okRun(calls) });
    try {
      await waitFor(() => polls === 1, 'the start-up poll');
      const client = new AbortController();
      const request = bridge.chat('/claude/slow/v1/chat/completions', 'Hello', undefined, client.signal).catch((error) => error);
      // The request is waiting for the first reading; the client goes away.
      await new Promise((resolve) => setTimeout(resolve, 100));
      client.abort();
      assert.equal((await request).name, 'AbortError');
      await new Promise((resolve) => setTimeout(resolve, 50));
      finishPoll({ ok: true, reading: { fiveHourPct: 10, sevenDayPct: 10, extraUsageEnabled: false } });
      await waitFor(() => bridge.logs.some((line) => / POST \/claude\/slow\/v1\/chat\/completions .*status=503/.test(line)), 'the request log line');
      assert.equal(calls.length, 0, 'no CLI run for a client that already left');
      // The profile itself is open: a client that stays gets its answer.
      assert.equal((await bridge.chat('/claude/slow/v1/chat/completions')).status, 200);
      assert.equal(calls.length, 1);
    } finally {
      await bridge.close();
    }
  });
});
