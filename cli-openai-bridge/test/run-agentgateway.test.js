// Tests for ../agentgateway/scripts/run-agentgateway.sh, ../gemini-web/gemini-web.sh and
// ../grok-web/grok-web.sh.
// A stand-in binary replaces agentgateway, and HOME is a scratch directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const SCRIPT = path.join(REPO, 'agentgateway/scripts/run-agentgateway.sh');
const FULL = path.join(REPO, 'agentgateway/agentgateway.yaml');
const NO_OPENROUTER = path.join(REPO, 'agentgateway/agentgateway.no-openrouter.yaml');
const TMP = mkdtempSync(path.join(tmpdir(), 'run-agentgateway-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// Stand-in for agentgateway: reports its arguments, umask and the two variables.
const FAKE_BIN = path.join(TMP, 'fake-agentgateway');
writeFileSync(
  FAKE_BIN,
  '#!/bin/sh\necho "args=$*"\necho "umask=$(umask)"\necho "licence=[${ENTERPRISE_AGENTGATEWAY_LICENSE_KEY-unset}]"\n' +
    'echo "openrouter=[${OPENROUTER_API_KEY-unset}]"\necho "other=[${OTHER_VAR-unset}]"\n',
  { mode: 0o755 },
);

let homes = 0;
/** Run the script with a fresh HOME. `envFile` is the content of the env file, or a function that creates it. */
function run(envFile, { mode = 0o600, env = {} } = {}) {
  const home = path.join(TMP, `home-${(homes += 1)}`);
  const dir = path.join(home, '.config/agentgateway');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'env');
  if (typeof envFile === 'function') envFile(file, home);
  else if (typeof envFile === 'string') {
    writeFileSync(file, envFile);
    chmodSync(file, mode);
  }
  const result = spawnSync('bash', [SCRIPT], {
    env: { PATH: process.env.PATH, HOME: home, AGENTGATEWAY_BIN: FAKE_BIN, ...env },
    encoding: 'utf8',
  });
  return { ...result, home, file, runtime: path.join(dir, 'run/agentgateway.runtime.yaml') };
}

/**
 * Reference for what run-agentgateway.sh does with the Vertex placeholders: with a project
 * it is substituted; without one, the llm.models entries that use its placeholder go, and
 * so do the failover targets that point at them. The region defaults to global.
 */
function renderVertex(text, { claude, gemini, region } = {}) {
  for (const [marker, project] of [['__VERTEX_CLAUDE_PROJECT__', claude], ['__VERTEX_GEMINI_PROJECT__', gemini]]) {
    if (project) {
      text = text.replaceAll(marker, () => project);
      continue;
    }
    const pin = marker === '__VERTEX_CLAUDE_PROJECT__' ? 'pin-gcp' : 'pin-gcp-gemini';
    const removed = [];
    text = text.split('\n\n').filter((entry) => {
      if (entry.startsWith(`    - name: ${pin}\n`)) return false;
      if (!entry.includes(marker)) return true;
      removed.push(/^ +- name: (\S+)$/m.exec(entry)[1]);
      return false;
    }).join('\n\n');
    for (const name of removed) text = text.replaceAll(new RegExp(`^ +- model: ${name}\\n +priority: \\d+\\n`, 'gm'), '');
  }
  return text.replaceAll('__VERTEX_REGION__', () => region || 'global');
}

/** What the rendered form of a repository config must be for the given HOME and Vertex settings. */
const rendered = (source, home, vertex) =>
  renderVertex(readFileSync(source, 'utf8')
    .replace(/^    # BEGIN subscription-router\n[^]*?^    # END subscription-router\n/m, '')
    .replace(/\n# BEGIN mcp\n[^]*?^# END mcp\n/m, '')
    .replaceAll('__BRIDGE_HOST__', '127.0.0.1').replaceAll('__BIND_ADDRESS__', '127.0.0.1')
    .replaceAll('__HOME__', () => home).replaceAll('__REPO_DIR__', () => REPO), vertex);

/** The failover targets of a virtual model in a config text, in file order. */
function targetsIn(text, name) {
  const match = new RegExp(`^ {4}- name: ${name}\\n {6}routing:\\n {8}failover:\\n {10}targets:\\n((?: {12,}\\S.*\\n?)+)`, 'm').exec(text);
  assert.ok(match, `virtual model ${name}`);
  return [...match[1].matchAll(/- model: (\S+)/g)].map((found) => found[1]);
}

/** The script passed `-f <runtime file>`, and that file is `source` with the real paths. */
function assertRuntime(result, source) {
  assert.ok(result.stdout.includes(`args=-f ${result.runtime}\n`), result.stdout);
  const text = readFileSync(result.runtime, 'utf8');
  assert.equal(text, rendered(source, result.home));
  assert.doesNotMatch(text, /__HOME__|__REPO_DIR__/);
  assert.ok(text.includes(`url: sqlite://${result.home}/.config/agentgateway/data.db\n`));
  assert.ok(text.includes(`- file: ${path.join(REPO, 'agentgateway/costs-local-zero.json')}\n`));
  assert.equal(statSync(result.runtime).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(result.runtime)).mode & 0o777, 0o700);
}

describe('run-agentgateway.sh', () => {
  test('parses allowlisted KEY=VALUE lines without executing anything', () => {
    const marker = path.join(TMP, 'executed');
    const result = run(
      [
        '# comment',
        '',
        `$(touch ${marker})`,
        `touch ${marker}`,
        '  ENTERPRISE_AGENTGATEWAY_LICENSE_KEY="licence $(touch ' + marker + ') `id` $HOME"  ',
        "OPENROUTER_API_KEY='sk-or-test=abc'",
        'OTHER_VAR=should-be-ignored',
        'PATH=/nonexistent',
        'not a key value line',
      ].join('\n'),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`licence=\\[licence \\$\\(touch ${marker.replace(/[/.]/g, '\\$&')}\\) \`id\` \\$HOME\\]`));
    assert.match(result.stdout, /openrouter=\[sk-or-test=abc\]/);
    assert.match(result.stdout, /other=\[unset\]/);
    assert.equal(existsSync(marker), false, 'nothing from the env file may be executed');
    assert.equal(result.stderr, '');
  });

  test('unquoted values, CRLF and a missing final newline are accepted', () => {
    const result = run('ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=abc123\r\nOPENROUTER_API_KEY=xyz');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /licence=\[abc123\]/);
    assert.match(result.stdout, /openrouter=\[xyz\]/);
  });

  test('without an OpenRouter key: the no-openrouter config, and no placeholder key is exported', () => {
    for (const content of ['ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=abc\n', 'OPENROUTER_API_KEY=\n', 'OPENROUTER_API_KEY=""\n', undefined]) {
      const result = run(content);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /openrouter=\[unset\]/);
      assert.doesNotMatch(result.stdout, /placeholder/);
      assertRuntime(result, NO_OPENROUTER);
    }
    // The same when an empty key is inherited from the environment.
    const inherited = run(undefined, { env: { OPENROUTER_API_KEY: '' } });
    assert.match(inherited.stdout, /openrouter=\[unset\]/);
    assertRuntime(inherited, NO_OPENROUTER);
  });

  test('with an OpenRouter key: agentgateway.yaml', () => {
    const result = run('OPENROUTER_API_KEY=sk-or-test\n');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /openrouter=\[sk-or-test\]/);
    assertRuntime(result, FULL);
  });

  test('AGENTGATEWAY_CONFIG wins, with or without an OpenRouter key, and is rendered the same way', () => {
    const custom = path.join(TMP, 'custom.yaml');
    writeFileSync(custom, 'database: sqlite://__HOME__/x.db\ncatalog: __REPO_DIR__/a.json\nplain: __HOME__ twice __HOME__\n');
    const plain = path.join(TMP, 'plain.yaml');
    writeFileSync(plain, 'config:\n  adminAddr: "127.0.0.1:15000"\n');
    for (const content of [undefined, 'OPENROUTER_API_KEY=sk-or-test\n']) {
      const result = run(content, { env: { AGENTGATEWAY_CONFIG: custom } });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`args=-f ${result.runtime}\n`), result.stdout);
      assert.equal(readFileSync(result.runtime, 'utf8'), rendered(custom, result.home));
      assert.doesNotMatch(result.stdout, /placeholder/);
      // A config without placeholders comes out unchanged.
      const unchanged = run(content, { env: { AGENTGATEWAY_CONFIG: plain } });
      assert.equal(unchanged.status, 0, unchanged.stderr);
      assert.equal(readFileSync(unchanged.runtime, 'utf8'), readFileSync(plain, 'utf8'));
    }
  });

  test('a missing AGENTGATEWAY_CONFIG is an error and agentgateway is not started', () => {
    const result = run(undefined, { env: { AGENTGATEWAY_CONFIG: path.join(TMP, 'missing.yaml') } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /config file not found/);
    assert.equal(result.stdout, '');
  });

  test('paths with characters special to sed, XML and the shell are rendered literally', () => {
    const odd = path.join(TMP, 'odd & <home>|\\1 $x');
    mkdirSync(odd);
    const result = spawnSync('bash', [SCRIPT], {
      env: { PATH: process.env.PATH, HOME: odd, AGENTGATEWAY_BIN: FAKE_BIN }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const runtime = path.join(odd, '.config/agentgateway/run/agentgateway.runtime.yaml');
    assert.ok(result.stdout.includes(`args=-f ${runtime}\n`), result.stdout);
    assert.equal(readFileSync(runtime, 'utf8'), rendered(NO_OPENROUTER, odd));
  });

  test('--render-only writes the rendered config to the given file and starts nothing', () => {
    const home = path.join(TMP, 'render-only-home');
    mkdirSync(home);
    const target = path.join(TMP, 'rendered.yaml');
    const result = spawnSync('bash', [SCRIPT, '--render-only', target], {
      env: { PATH: process.env.PATH, HOME: home, AGENTGATEWAY_BIN: FAKE_BIN }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${target}\n`);
    assert.equal(readFileSync(target, 'utf8'), rendered(NO_OPENROUTER, home));
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(existsSync(path.join(home, '.config')), false, 'the real runtime file is not touched');
  });

  test('sets umask 077', () => {
    const result = run(undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /umask=0?077\n/);
  });

  test('refuses a symlinked env file, naming the file but not its contents', () => {
    const result = run((file, home) => {
      const real = path.join(home, 'real-env');
      writeFileSync(real, 'ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=secret-value\n', { mode: 0o600 });
      symlinkSync(real, file);
    });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(result.file));
    assert.match(result.stderr, /symbolic link/);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-value/);
    assert.equal(result.stdout, '', 'agentgateway must not be started');
  });

  test('refuses an env file that group or others can access', () => {
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      const result = run('ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=secret-value\n', { mode });
      assert.notEqual(result.status, 0, mode.toString(8));
      assert.ok(result.stderr.includes(result.file));
      assert.doesNotMatch(result.stdout + result.stderr, /secret-value/);
      assert.equal(result.stdout, '');
    }
    assert.equal(run('ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=x\n', { mode: 0o400 }).status, 0);
  });
});

describe('run-agentgateway.sh and Vertex AI', () => {
  const CLAUDE = 'example-claude-project';
  const GEMINI = 'example-gemini-project';
  const VERTEX_MODELS = ['vertex-opus', 'vertex-sonnet', 'vertex-haiku', 'vertex-gemini-flash'];
  const SUBSCRIPTIONS = {
    high: ['gemini-carbon', 'claude-primary-opus', 'claude-secondary-opus', 'codex-astra'],
    medium: ['gemini-neon', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra'],
    low: ['gemini-hydrogen', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra'],
  };
  // super-high: Claude Fable on both profiles, then Codex. It does not start with gemini-web.
  const SUPER = ['claude-primary-fable', 'claude-secondary-fable', 'codex-astra'];
  const OR_SUPER = ['or-super-high-fable', 'or-super-high-gemini'];
  const withoutComments = (text) => text.split('\n').map((line) => line.replace(/#.*$/, '')).join('\n');
  const modelNames = (text) => [...withoutComments(text).matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1]);

  let renders = 0;
  /** Render with --render-only in a fresh HOME. `envFile` is the content of the env file, if any. */
  function render(env = {}, envFile) {
    const home = path.join(TMP, `render-home-${(renders += 1)}`);
    mkdirSync(home);
    if (envFile !== undefined) {
      mkdirSync(path.join(home, '.config/agentgateway'), { recursive: true });
      writeFileSync(path.join(home, '.config/agentgateway/env'), envFile, { mode: 0o600 });
    }
    const target = path.join(home, 'rendered.yaml');
    const result = spawnSync('bash', [SCRIPT, '--render-only', target], {
      env: { PATH: process.env.PATH, HOME: home, AGENTGATEWAY_BIN: FAKE_BIN, ...env }, encoding: 'utf8',
    });
    return { ...result, home, target, text: existsSync(target) ? readFileSync(target, 'utf8') : null };
  }
  /** The render succeeded, left no placeholder, and every virtual model has a target. */
  function assertUsable(result) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.text, /__[A-Z_]+__/);
    assert.equal(statSync(result.target).mode & 0o777, 0o600);
    assert.doesNotMatch(result.text, /targets:\s*\n(?!\s+-\s+model:)/);
    assert.doesNotMatch(result.text, /\n{3,}/);
    // Every failover target names a model that is defined, and no name is defined twice.
    const names = modelNames(result.text);
    assert.equal(new Set(names).size, names.length);
    for (const [, name] of withoutComments(result.text).matchAll(/- model: (\S+)/g)) assert.ok(names.includes(name), name);
  }
  const KEY = { OPENROUTER_API_KEY: 'sk-or-test' };

  test('both projects set: all four models and targets, placeholders substituted, region global', () => {
    const result = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI });
    assertUsable(result);
    assert.equal(result.text, rendered(FULL, result.home, { claude: CLAUDE, gemini: GEMINI }));
    for (const name of VERTEX_MODELS) assert.ok(modelNames(result.text).includes(name), name);
    for (const [name, model, project] of [
      ['vertex-opus', 'claude-opus-5-5', CLAUDE], ['vertex-sonnet', 'claude-sonnet-5', CLAUDE],
      ['vertex-haiku', 'claude-haiku-4-5', CLAUDE], ['vertex-gemini-flash', 'google/gemini-2.5-flash', GEMINI],
    ]) {
      assert.ok(result.text.includes(
        `    - name: ${name}\n      visibility: internal\n      provider: vertex\n      params:\n        model: ${model}\n` +
        `        vertexProject: ${project}\n        vertexRegion: global\n      auth:\n        gcp:\n          type: accessToken\n` +
        '      health:\n        unhealthyExpression: "response.code == 429 || response.code >= 500"\n' +
        '        eviction:\n          duration: 900s\n          consecutiveFailures: 1\n',
      ), name);
    }
    assert.deepEqual(targetsIn(result.text, 'high'), [...SUBSCRIPTIONS.high, 'vertex-opus', 'or-high', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'medium'), [...SUBSCRIPTIONS.medium, 'vertex-sonnet', 'or-medium', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'low'), [...SUBSCRIPTIONS.low, 'vertex-haiku', 'vertex-gemini-flash', 'or-low', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'grok'), ['grok-web-expert', 'or-grok']);
    assert.deepEqual(targetsIn(result.text, 'super-high'), [...SUPER, 'vertex-opus', ...OR_SUPER, 'grok-web-expert']);
    assert.match(result.text, /retry:\n\s+attempts: 15\n\s+codes: \[429, 500, 502, 503, 504\]\n/);
  });

  test('a custom region is used for every Vertex model', () => {
    const result = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI, VERTEX_REGION: 'europe-west1' });
    assertUsable(result);
    assert.equal(result.text.match(/vertexRegion: europe-west1\n/g).length, 4);
    assert.doesNotMatch(result.text, /vertexRegion: global/);
    assert.equal(result.text, rendered(FULL, result.home, { claude: CLAUDE, gemini: GEMINI, region: 'europe-west1' }));
    // An empty region means the default.
    const empty = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_REGION: '' });
    assertUsable(empty);
    assert.equal(empty.text.match(/vertexRegion: global\n/g).length, 3);
  });

  test('neither project set: no Vertex model, target or placeholder, and the tiers are as before', () => {
    for (const env of [KEY, { ...KEY, VERTEX_CLAUDE_PROJECT: '', VERTEX_GEMINI_PROJECT: '' }, { ...KEY, VERTEX_REGION: 'europe-west1' }]) {
      const result = render(env);
      assertUsable(result);
      assert.doesNotMatch(withoutComments(result.text), /vertex/i);
      assert.doesNotMatch(result.text, /__VERTEX/);
      assert.equal(result.text, rendered(FULL, result.home));
      assert.deepEqual(targetsIn(result.text, 'high'), [...SUBSCRIPTIONS.high, 'or-high', 'grok-web-expert']);
      assert.deepEqual(targetsIn(result.text, 'medium'), [...SUBSCRIPTIONS.medium, 'or-medium', 'grok-web-expert']);
      assert.deepEqual(targetsIn(result.text, 'low'), [...SUBSCRIPTIONS.low, 'or-low', 'grok-web-expert']);
      assert.deepEqual(targetsIn(result.text, 'grok'), ['grok-web-expert', 'or-grok']);
      assert.deepEqual(targetsIn(result.text, 'super-high'), [...SUPER, ...OR_SUPER, 'grok-web-expert']);
      // Apart from the Vertex entries, nothing of the source is lost.
      const kept = modelNames(readFileSync(FULL, 'utf8')).filter(name => ![...VERTEX_MODELS, 'pin-gcp', 'pin-gcp-gemini'].includes(name));
      assert.deepEqual(modelNames(result.text), kept);
    }
  });

  test('only the Claude project set: no vertex-gemini-flash', () => {
    const result = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE });
    assertUsable(result);
    assert.equal(result.text, rendered(FULL, result.home, { claude: CLAUDE }));
    assert.doesNotMatch(withoutComments(result.text), /vertex-gemini-flash|gemini-2\.5-flash/);
    assert.equal(result.text.match(new RegExp(`vertexProject: ${CLAUDE}\\n`, 'g')).length, 3);
    assert.deepEqual(targetsIn(result.text, 'high'), [...SUBSCRIPTIONS.high, 'vertex-opus', 'or-high', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'medium'), [...SUBSCRIPTIONS.medium, 'vertex-sonnet', 'or-medium', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'low'), [...SUBSCRIPTIONS.low, 'vertex-haiku', 'or-low', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'super-high'), [...SUPER, 'vertex-opus', ...OR_SUPER, 'grok-web-expert']);
  });

  test('only the Gemini project set: no Claude on Vertex', () => {
    const result = render({ ...KEY, VERTEX_GEMINI_PROJECT: GEMINI });
    assertUsable(result);
    assert.equal(result.text, rendered(FULL, result.home, { gemini: GEMINI }));
    assert.doesNotMatch(withoutComments(result.text), /vertex-(opus|sonnet|haiku)/);
    assert.equal(result.text.match(/provider: vertex\n/g).length, 1);
    assert.ok(result.text.includes(`        vertexProject: ${GEMINI}\n        vertexRegion: global\n`));
    assert.deepEqual(targetsIn(result.text, 'high'), [...SUBSCRIPTIONS.high, 'or-high', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'medium'), [...SUBSCRIPTIONS.medium, 'or-medium', 'grok-web-expert']);
    assert.deepEqual(targetsIn(result.text, 'low'), [...SUBSCRIPTIONS.low, 'vertex-gemini-flash', 'or-low', 'grok-web-expert']);
    // The Vertex step of super-high is Claude (vertex-opus), so the Gemini project does not bring it back.
    assert.deepEqual(targetsIn(result.text, 'super-high'), [...SUPER, ...OR_SUPER, 'grok-web-expert']);
  });

  test('without an OpenRouter key: Vertex is kept or removed in the no-openrouter config', () => {
    const both = render({ VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI });
    assertUsable(both);
    assert.equal(both.text, rendered(NO_OPENROUTER, both.home, { claude: CLAUDE, gemini: GEMINI }));
    assert.doesNotMatch(withoutComments(both.text), /openrouter/i);
    assert.deepEqual(targetsIn(both.text, 'high'), [...SUBSCRIPTIONS.high, 'vertex-opus', 'grok-web-expert']);
    assert.deepEqual(targetsIn(both.text, 'medium'), [...SUBSCRIPTIONS.medium, 'vertex-sonnet', 'grok-web-expert']);
    assert.deepEqual(targetsIn(both.text, 'low'), [...SUBSCRIPTIONS.low, 'vertex-haiku', 'vertex-gemini-flash', 'grok-web-expert']);
    assert.deepEqual(targetsIn(both.text, 'grok'), ['grok-web-expert']);
    assert.deepEqual(targetsIn(both.text, 'super-high'), [...SUPER, 'vertex-opus', 'grok-web-expert']);
    assert.doesNotMatch(withoutComments(both.text), /or-super-high|claude-fable-5\.2|gemini-4-carbon/);

    const neither = render();
    assertUsable(neither);
    assert.doesNotMatch(withoutComments(neither.text), /vertex|openrouter/i);
    for (const tier of ['high', 'medium', 'low']) assert.deepEqual(targetsIn(neither.text, tier), [...SUBSCRIPTIONS[tier], 'grok-web-expert']);
    assert.deepEqual(targetsIn(neither.text, 'grok'), ['grok-web-expert']);
    assert.deepEqual(targetsIn(neither.text, 'super-high'), [...SUPER, 'grok-web-expert']);
  });

  test('super-high in the four combinations of Vertex and OpenRouter, and no virtual model is ever empty', () => {
    const vertex = { VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI };
    const cases = [
      [{ ...KEY, ...vertex }, [...SUPER, 'vertex-opus', ...OR_SUPER, 'grok-web-expert']],
      [KEY, [...SUPER, ...OR_SUPER, 'grok-web-expert']],
      [vertex, [...SUPER, 'vertex-opus', 'grok-web-expert']],
      [{}, [...SUPER, 'grok-web-expert']],
    ];
    for (const [env, expected] of cases) {
      const result = render(env);
      assertUsable(result);
      const superHigh = targetsIn(result.text, 'super-high');
      assert.deepEqual(superHigh, expected);
      // super-high never uses gemini-web or the unpinned claude-fable model.
      assert.ok(!superHigh.some((name) => name.startsWith('gemini-') || name === 'claude-fable'));
      for (const name of ['super-high', 'high', 'medium', 'low', 'grok']) {
        const targets = targetsIn(result.text, name);
        assert.ok(targets.length >= 1, name);
        if (name !== 'grok') assert.equal(targets.at(-1), 'grok-web-expert', name);
      }
      // The other tiers do not use Fable.
      for (const tier of ['high', 'medium', 'low']) {
        assert.ok(!targetsIn(result.text, tier).some((name) => /fable|or-super-high/.test(name)), tier);
      }
      for (const profile of ['primary', 'secondary']) {
        assert.ok(result.text.includes(
          `    - name: claude-${profile}-fable\n      visibility: internal\n      provider:\n        custom:\n          formats:\n            - type: completions\n` +
          `      params:\n        model: claude-fable-5-2\n        baseUrl: http://127.0.0.1:18780/claude/${profile}/v1\n` +
          '      health:\n        unhealthyExpression: "response.code == 429 || response.code >= 500"\n' +
          '        eviction:\n          duration: 900s\n          consecutiveFailures: 1\n',
        ), profile);
      }
      const attempts = Number(/retry:\n\s+attempts: (\d+)/.exec(result.text)[1]);
      assert.equal(attempts, 15);
      assert.ok(attempts + 1 >= superHigh.length * 2);
    }
  });

  test('the env file supplies the Vertex settings and wins over the environment', () => {
    const fromFile = render({}, `OPENROUTER_API_KEY=sk-or-test\nVERTEX_CLAUDE_PROJECT=${CLAUDE}\nVERTEX_GEMINI_PROJECT="${GEMINI}"\nVERTEX_REGION=us-east5\n`);
    assertUsable(fromFile);
    assert.equal(fromFile.text, rendered(FULL, fromFile.home, { claude: CLAUDE, gemini: GEMINI, region: 'us-east5' }));

    const fileWins = render({ ...KEY, VERTEX_CLAUDE_PROJECT: 'from-environment', VERTEX_GEMINI_PROJECT: GEMINI }, `VERTEX_CLAUDE_PROJECT=${CLAUDE}\n`);
    assertUsable(fileWins);
    assert.equal(fileWins.text, rendered(FULL, fileWins.home, { claude: CLAUDE, gemini: GEMINI }));
    assert.doesNotMatch(fileWins.text, /from-environment/);

    // An empty line in the env file switches the setting off.
    const off = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI }, 'VERTEX_GEMINI_PROJECT=\n');
    assertUsable(off);
    assert.equal(off.text, rendered(FULL, off.home, { claude: CLAUDE }));
  });

  test('a project or region with other characters is refused, and the value is not printed', () => {
    const bad = [
      'two words', 'project\n    apiKey: injected', 'project # comment', '"quoted"', "it's", '{a: b}', '[a]', 'a,b', 'a/b',
      '$HOME', '`id`', 'a\\b', '<your-gcp-project-for-claude-on-vertex>', 'projéct', 'tab\there', '&anchor', '*alias', 'a|b', '!tag', '%x', '@x',
    ];
    for (const name of ['VERTEX_CLAUDE_PROJECT', 'VERTEX_GEMINI_PROJECT', 'VERTEX_REGION']) {
      for (const value of bad) {
        const result = render({ ...KEY, VERTEX_CLAUDE_PROJECT: CLAUDE, [name]: value });
        assert.notEqual(result.status, 0, `${name}=${JSON.stringify(value)}`);
        assert.ok(result.stderr.includes(name), result.stderr);
        assert.ok(!result.stderr.includes(value) && !result.stdout.includes(value), `the value of ${name} must not be printed`);
        assert.equal(result.text, null, 'nothing is rendered');
      }
    }
    // The same for a value from the env file, and the gateway is not started.
    const fromFile = run('VERTEX_CLAUDE_PROJECT=bad value: x\n');
    assert.notEqual(fromFile.status, 0);
    assert.match(fromFile.stderr, /VERTEX_CLAUDE_PROJECT may only contain/);
    assert.doesNotMatch(fromFile.stderr, /bad value/);
    assert.equal(fromFile.stdout, '', 'agentgateway must not be started');
    assert.equal(existsSync(fromFile.runtime), false);
    // Every allowed character is accepted.
    const ok = render({ ...KEY, VERTEX_CLAUDE_PROJECT: 'example.com:Proj_1-a', VERTEX_REGION: 'us-central1' });
    assertUsable(ok);
    assert.equal(ok.text.match(/vertexProject: example\.com:Proj_1-a\n\s+vertexRegion: us-central1\n/g).length, 3);
  });

  test('starting the gateway uses the same rendering for the runtime file', () => {
    const result = run(`OPENROUTER_API_KEY=sk-or-test\nVERTEX_CLAUDE_PROJECT=${CLAUDE}\n`, { env: { VERTEX_GEMINI_PROJECT: GEMINI } });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`args=-f ${result.runtime}\n`), result.stdout);
    assert.equal(readFileSync(result.runtime, 'utf8'), rendered(FULL, result.home, { claude: CLAUDE, gemini: GEMINI }));
    assert.equal(statSync(result.runtime).mode & 0o777, 0o600);
  });

  test('AGENTGATEWAY_CONFIG: a config without Vertex is untouched, and one with Vertex is rendered the same way', () => {
    const plain = path.join(TMP, 'vertex-plain.yaml');
    writeFileSync(plain, 'config:\n  adminAddr: "127.0.0.1:15000"\n\nllm:\n  models:\n    - name: a\n      provider: openrouter\n');
    // Vertex models written out by hand, without placeholders, are left alone as well.
    const literal = path.join(TMP, 'vertex-literal.yaml');
    writeFileSync(literal, 'llm:\n  models:\n    - name: vertex-opus\n      provider: vertex\n      params:\n        vertexProject: example-claude-project\n');
    for (const source of [plain, literal]) {
      for (const vertex of [{}, { VERTEX_CLAUDE_PROJECT: CLAUDE, VERTEX_GEMINI_PROJECT: GEMINI, VERTEX_REGION: 'us-east5' }]) {
        const result = render({ AGENTGATEWAY_CONFIG: source, ...vertex });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.text, readFileSync(source, 'utf8'));
      }
    }
    for (const vertex of [undefined, { claude: CLAUDE }, { gemini: GEMINI }, { claude: CLAUDE, gemini: GEMINI, region: 'us-east5' }]) {
      const env = { AGENTGATEWAY_CONFIG: path.join(REPO, 'agentgateway/agentgateway.example.yaml') };
      if (vertex?.claude) env.VERTEX_CLAUDE_PROJECT = vertex.claude;
      if (vertex?.gemini) env.VERTEX_GEMINI_PROJECT = vertex.gemini;
      if (vertex?.region) env.VERTEX_REGION = vertex.region;
      const result = render(env);
      assertUsable(result);
      assert.equal(result.text, rendered(env.AGENTGATEWAY_CONFIG, result.home, vertex));
    }
  });

  test('a config that cannot be rendered safely without Vertex is refused', () => {
    const entry = (name, marker) => `    - name: ${name}\n      provider: vertex\n      params:\n        vertexProject: ${marker}\n`;
    const tier = (targets) => `  virtualModels:\n    - name: high\n      routing:\n        failover:\n          targets:\n${targets.map((name, i) => `            - model: ${name}\n              priority: ${i}\n`).join('')}`;
    const write = (name, text) => {
      const file = path.join(TMP, name);
      writeFileSync(file, text);
      return file;
    };
    // The only target of a virtual model would go.
    const lonely = write('vertex-lonely.yaml', `llm:\n  models:\n${entry('vertex-opus', '__VERTEX_CLAUDE_PROJECT__')}\n${tier(['vertex-opus'])}`);
    let result = render({ AGENTGATEWAY_CONFIG: lonely });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /left without failover targets/);
    assert.equal(result.text, null);
    assert.equal(render({ AGENTGATEWAY_CONFIG: lonely, VERTEX_CLAUDE_PROJECT: CLAUDE }).status, 0);
    // Entries that are not separated by blank lines cannot be told apart.
    const dense = write('vertex-dense.yaml', `llm:\n  models:\n    - name: local\n      provider: openrouter\n${entry('vertex-opus', '__VERTEX_CLAUDE_PROJECT__')}\n${tier(['local', 'vertex-opus'])}`);
    result = render({ AGENTGATEWAY_CONFIG: dense });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /__VERTEX_CLAUDE_PROJECT__ is not inside a single llm\.models entry/);
    assert.equal(result.text, null);
    // A removed model that is still referred to elsewhere.
    const dangling = write('vertex-dangling.yaml', `llm:\n  models:\n${entry('vertex-gemini-flash', '__VERTEX_GEMINI_PROJECT__')}\n    - name: local\n      provider: openrouter\n\n${tier(['local'])}\n  other:\n    fallback: vertex-gemini-flash\n`);
    result = render({ AGENTGATEWAY_CONFIG: dangling });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /removed model vertex-gemini-flash is left over/);
    // With a comment after the target, and a target without a priority line, removal still works.
    const loose = write('vertex-loose.yaml', `llm:\n  models:\n    # Vertex\n${entry('vertex-opus', '__VERTEX_CLAUDE_PROJECT__')}\n    - name: local\n      provider: openrouter\n\n  virtualModels:\n    - name: high\n      routing:\n        failover:\n          targets:\n            - model: vertex-opus # first\n            - model: local\n              priority: 1\n`);
    result = render({ AGENTGATEWAY_CONFIG: loose });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.text, 'llm:\n  models:\n    - name: local\n      provider: openrouter\n\n  virtualModels:\n    - name: high\n      routing:\n        failover:\n          targets:\n            - model: local\n              priority: 1\n');
  });
});

describe('agentgateway configs', () => {
  const code = (file) => readFileSync(file, 'utf8').split('\n').map((line) => line.replace(/#.*$/, '')).join('\n');
  const CLAUDE_PROFILE_MODELS = [
    'claude-primary-opus', 'claude-primary-sonnet', 'claude-primary-fable',
    'claude-secondary-opus', 'claude-secondary-sonnet', 'claude-secondary-fable',
  ];
  const LOCAL_MODELS = [
    'gemini-carbon', 'gemini-neon', 'gemini-hydrogen', 'claude-opus', 'claude-sonnet', 'claude-fable', ...CLAUDE_PROFILE_MODELS,
    'codex-astra', 'grok-web-expert', 'grok-web-fast',
  ];
  const CATALOG = path.join(REPO, 'agentgateway/costs-local-zero.json');
  /** The failover targets (or their priorities) of a virtual model, in file order. */
  const block = (file, name) => {
    const match = new RegExp(`^ {4}- name: ${name}\\n {6}routing:\\n {8}failover:\\n {10}targets:\\n((?: {12,}\\S.*\\n?)+)`, 'm').exec(code(file));
    assert.ok(match, `virtual model ${name} in ${path.basename(file)}`);
    return match[1];
  };
  const targets = (file, name) => [...block(file, name).matchAll(/- model: (\S+)/g)].map((match) => match[1]);
  const priorities = (file, name) => [...block(file, name).matchAll(/priority: (\d+)/g)].map((match) => Number(match[1]));

  test('agentgateway.no-openrouter.yaml is in sync with agentgateway.yaml', () => {
    const result = spawnSync(process.execPath, [path.join(REPO, 'agentgateway/scripts/generate-no-openrouter.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });

  test('the no-openrouter config has no OpenRouter model, target or key, and keeps the local ones', () => {
    const text = code(NO_OPENROUTER);
    assert.doesNotMatch(text, /openrouter/i);
    for (const name of ['or-high', 'or-medium', 'or-low', 'or-super-high-fable', 'or-super-high-gemini', 'or-grok', 'image']) {
      assert.doesNotMatch(text, new RegExp(`:\\s*${name}\\s*$`, 'm'), name);
    }
    for (const name of LOCAL_MODELS) assert.match(text, new RegExp(`- name: ${name}$`, 'm'), name);
    for (const tier of ['super-high', 'high', 'medium', 'low', 'grok']) assert.match(text, new RegExp(`- name: ${tier}$`, 'm'), tier);
    assert.equal(text.match(/- model: /g).length, 60, '25 base targets plus 35 tool, secondary and pin targets');
    // grok-web stays: last in every tier, and the only target of the grok alias.
    assert.deepEqual(targets(NO_OPENROUTER, 'high'), ['gemini-carbon', 'claude-primary-opus', 'claude-secondary-opus', 'codex-astra', 'vertex-opus', 'grok-web-expert']);
    assert.deepEqual(targets(NO_OPENROUTER, 'medium'), ['gemini-neon', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra', 'vertex-sonnet', 'grok-web-expert']);
    assert.deepEqual(targets(NO_OPENROUTER, 'low'), ['gemini-hydrogen', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra', 'vertex-haiku', 'vertex-gemini-flash', 'grok-web-expert']);
    assert.deepEqual(targets(NO_OPENROUTER, 'grok'), ['grok-web-expert']);
    assert.deepEqual(targets(NO_OPENROUTER, 'super-high'), ['claude-primary-fable', 'claude-secondary-fable', 'codex-astra', 'vertex-opus', 'grok-web-expert']);
    assert.deepEqual(priorities(NO_OPENROUTER, 'super-high'), [0, 1, 2, 3, 6]);
    for (const tier of ['high', 'medium']) assert.deepEqual(priorities(NO_OPENROUTER, tier), [0, 1, 2, 3, 4, 6], tier);
    assert.deepEqual(priorities(NO_OPENROUTER, 'low'), [0, 1, 2, 3, 4, 5, 7]);
    // The full config still has them.
    assert.match(code(FULL), /provider: openrouter/);
    assert.equal(code(FULL).match(/- model: /g).length, 86);
    assert.deepEqual(targets(FULL, 'pin-gcp'), ['vertex-sonnet']);
    assert.deepEqual(targets(FULL, 'pin-gcp-gemini'), ['vertex-gemini-flash']);
    assert.deepEqual(targets(FULL, 'pin-or'), ['or-medium']);
    assert.doesNotMatch(text, /name: pin-or/);
  });

  test('full config: grok-web is the last target of every tier, and grok is a virtual model', () => {
    assert.deepEqual(targets(FULL, 'high'), ['gemini-carbon', 'claude-primary-opus', 'claude-secondary-opus', 'codex-astra', 'vertex-opus', 'or-high', 'grok-web-expert']);
    assert.deepEqual(targets(FULL, 'medium'), ['gemini-neon', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra', 'vertex-sonnet', 'or-medium', 'grok-web-expert']);
    assert.deepEqual(targets(FULL, 'low'), ['gemini-hydrogen', 'claude-primary-sonnet', 'claude-secondary-sonnet', 'codex-astra', 'vertex-haiku', 'vertex-gemini-flash', 'or-low', 'grok-web-expert']);
    // super-high: Fable on both Claude profiles first, no gemini-web, and Opus on Vertex.
    assert.deepEqual(targets(FULL, 'super-high'), [
      'claude-primary-fable', 'claude-secondary-fable', 'codex-astra', 'vertex-opus', 'or-super-high-fable', 'or-super-high-gemini', 'grok-web-expert',
    ]);
    assert.deepEqual(priorities(FULL, 'super-high'), [0, 1, 2, 3, 4, 5, 6]);
    // The unprofiled claude-* models are not in any tier.
    for (const tier of ['super-high', 'high', 'medium', 'low', 'grok']) {
      for (const name of ['claude-opus', 'claude-sonnet', 'claude-fable']) assert.ok(!targets(FULL, tier).includes(name), `${tier} ${name}`);
    }
    assert.deepEqual(targets(FULL, 'grok'), ['grok-web-expert', 'or-grok']);
    const text = code(FULL);
    for (const tier of ['high', 'medium']) assert.deepEqual(priorities(FULL, tier), [0, 1, 2, 3, 4, 5, 6], tier);
    assert.deepEqual(priorities(FULL, 'low'), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(priorities(FULL, 'grok'), [0, 1]);
    // No name is used twice across models and virtual models.
    const names = [...text.matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1]);
    assert.equal(new Set(names).size, names.length, names.join(' '));
    assert.match(text, /- name: or-grok\n\s+visibility: internal\n\s+provider: openrouter\n\s+params:\n\s+model: x-ai\/grok-4\.7\n/);
    for (const [name, model] of [['or-super-high-fable', 'anthropic/claude-fable-5.2'], ['or-super-high-gemini', 'google/gemini-4-carbon']]) {
      assert.ok(text.includes(
        `    - name: ${name}\n      visibility: internal\n      provider: openrouter\n      params:\n        model: ${model}\n` +
        '        apiKey: "$OPENROUTER_API_KEY"\n      health:\n        unhealthyExpression: "response.code == 429 || response.code >= 500"\n' +
        '        eviction:\n          duration: 900s\n          consecutiveFailures: 1\n',
      ), name);
    }
    for (const name of ['grok-web-expert', 'grok-web-fast']) {
      assert.match(text, new RegExp(`- name: ${name}\\n\\s+visibility: internal\\n[^]*?model: ${name}\\n\\s+baseUrl: http://__BRIDGE_HOST__:18780/grok/v1\\n`));
    }
    // Each Claude profile model points at its bridge profile path, with the tier's Claude model.
    for (const [name, model, profile] of [
      ['claude-primary-opus', 'claude-opus', 'primary'], ['claude-primary-sonnet', 'claude-sonnet', 'primary'],
      ['claude-secondary-opus', 'claude-opus', 'secondary'], ['claude-secondary-sonnet', 'claude-sonnet', 'secondary'],
      ['claude-primary-fable', 'claude-fable-5-2', 'primary'], ['claude-secondary-fable', 'claude-fable-5-2', 'secondary'],
    ]) {
      assert.match(text, new RegExp(`- name: ${name}\\n\\s+visibility: internal\\n[^]*?model: ${model}\\n\\s+baseUrl: http://__BRIDGE_HOST__:18780/claude/${profile}/v1\\n`), name);
    }
    // Two attempts per priority for a cold cascade through all eight of the longest tier (low).
    const attempts = Number(/retry:\n\s+attempts: (\d+)/.exec(text)[1]);
    assert.equal(attempts, 15);
    assert.ok(attempts + 1 >= targets(FULL, 'low').length * 2, `retry.attempts is ${attempts}`);
    assert.match(text, /codes: \[429, 500, 502, 503, 504\]/);
  });

  test('every eviction lasts as long as requestTimeout (900s)', () => {
    for (const file of [FULL, NO_OPENROUTER]) {
      const text = code(file);
      assert.match(text, /requestTimeout: 900s/);
      const durations = text.match(/duration: \S+/g);
      assert.ok(durations.length >= 7);
      for (const duration of durations) assert.equal(duration, 'duration: 900s');
    }
  });

  test('both configs load the zero-cost overlay for the local models', () => {
    for (const file of [FULL, NO_OPENROUTER]) {
      assert.match(code(file), /modelCatalog:\n\s+- file: __REPO_DIR__\/agentgateway\/costs-local-zero\.json\n/);
      assert.match(code(file), /database:\n\s+url: sqlite:\/\/__HOME__\/\.config\/agentgateway\/data\.db\n/);
    }
    const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
    assert.equal(Object.hasOwn(catalog, 'metadata'), false, 'an overlay has no metadata');
    assert.deepEqual(Object.keys(catalog.providers), ['custom']);
    // Every local gateway model, plus claude-fable-5-2, the bridge model behind claude-*-fable.
    assert.deepEqual(Object.keys(catalog.providers.custom.models).sort(), [...LOCAL_MODELS, 'claude-fable-5-2'].sort());
    for (const model of Object.values(catalog.providers.custom.models)) {
      assert.deepEqual(model, { rates: { input: '0', output: '0' } });
    }
  });
});

describe('gemini-web.sh and grok-web.sh', () => {
  // A stand-in "node" that prints the script it was asked to run.
  const bin = path.join(TMP, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });

  for (const name of ['gemini-web', 'grok-web']) {
    test(`${name}.sh runs the ${name}.js of its own checkout, also through a symlink`, () => {
      const link = path.join(TMP, name);
      symlinkSync(path.join(REPO, `${name}/${name}.sh`), link);
      for (const launcher of [path.join(REPO, `${name}/${name}.sh`), link]) {
        const result = spawnSync(launcher, ['--version'], {
          env: { PATH: `${bin}:/usr/bin:/bin` }, cwd: TMP, encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `${path.join(REPO, `${name}/bin/${name}.js`)} --version\n`);
      }
    });
  }

  test('the bridge LaunchAgent template points GEMINI_WEB_BIN and GROK_WEB_BIN at the launchers in this repository', () => {
    const plist = readFileSync(path.join(REPO, 'launchd/local.subscription-model-gateway.bridge.plist.template'), 'utf8');
    for (const [key, name] of [['GEMINI_WEB_BIN', 'gemini-web'], ['GROK_WEB_BIN', 'grok-web']]) {
      assert.match(plist, new RegExp(`<key>${key}</key>\\s*<string>__REPO_DIR__/${name}/${name}\\.sh</string>`));
    }
  });
});

describe('repository files are generic', () => {
  const read = (file) => readFileSync(path.join(REPO, file), 'utf8');
  const LABELS = ['local.subscription-model-gateway.bridge', 'local.subscription-model-gateway.agentgateway'];

  test('the LaunchAgent templates carry their label and only placeholder paths', () => {
    for (const label of LABELS) {
      const plist = read(`launchd/${label}.plist.template`);
      assert.match(plist, new RegExp(`<key>Label</key>\\s*<string>${label.replaceAll('.', '\\.')}</string>`));
      assert.match(plist, /<key>HOME<\/key>\s*<string>__HOME__<\/string>/);
      assert.match(plist, /__REPO_DIR__\//);
      assert.doesNotMatch(plist, /\/Users\//);
    }
  });

  test('the configs and the example hold no home directory and no session key', () => {
    for (const file of ['agentgateway/agentgateway.yaml', 'agentgateway/agentgateway.no-openrouter.yaml', 'agentgateway/agentgateway.example.yaml']) {
      const text = read(file);
      assert.doesNotMatch(text, /\/Users\/|\/home\//, file);
      assert.doesNotMatch(text, /^\s*session:/m, file);
      assert.match(text, /sqlite:\/\/__HOME__\//, file);
      assert.match(text, /file: __REPO_DIR__\//, file);
    }
  });

  test('agentgateway.example.yaml has the same settings as agentgateway.yaml', () => {
    const settings = (file) => read(file).split('\n').map((line) => line.replace(/\s*#.*$/, '')).filter((line) => line.trim() !== '').join('\n');
    assert.equal(settings('agentgateway/agentgateway.example.yaml'), settings('agentgateway/agentgateway.yaml'));
  });
});

test('container rendering enables the early LLM plugin and uses only mounted paths', () => {
  const target = path.join(TMP, 'container.yaml');
  const library = '/plugins/libagw_plugin_subscription_router.so';
  const env = { PATH: process.env.PATH, HOME: TMP, AGW_PLUGIN_SO: library };
  const result = spawnSync('bash', [SCRIPT, '--render-container', target], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(target, 'utf8');
  assert.doesNotMatch(text, /__[A-Z_]+__|provider: openrouter/);
  assert.match(text, /llm:\n  gateways:\n    - cli\n\n  policies:\n(?:    #.*\n)*    plugins:\n      - name: subscription-router/);
  assert.ok(text.includes(`plugin: '${library}'\n        order: early`));
  assert.match(text, /quotaStatusUrl: http:\/\/host\.docker\.internal:18780\/claude\/profiles\/status/);
  assert.match(text, /alertWebhookUrlEnv: SUBSCRIPTION_ROUTER_ALERT_WEBHOOK/);
  assert.equal(text.match(/bindAddress: 0\.0\.0\.0/g)?.length, 3);
  assert.match(text, /adminAddr: "0\.0\.0\.0:15000"/);
  assert.match(text, /statsAddr: "0\.0\.0\.0:15020"/);
  assert.equal(text.match(/baseUrl: http:\/\/host\.docker\.internal:18780/g)?.length, 15);
  for (const file of ['quota-state.json', 'alert-state.json', 'data.db']) {
    assert.ok(text.includes(`/gateway/.config/agentgateway/${file}`));
  }
  assert.ok(text.includes('/repo/agentgateway/costs-local-zero.json'));
  assert.equal(statSync(target).mode & 0o777, 0o600);
});

test('native rendering stays on loopback and skips unsigned libraries on Darwin', () => {
  const result = run(undefined, { env: { AGW_PLUGIN_SO: '/plugins/test.so', BIND_ADDRESS: '0.0.0.0' } });
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(result.runtime, 'utf8');
  assert.equal(text.match(/bindAddress: 127\.0\.0\.1/g)?.length, 3);
  assert.equal(text.includes('    plugins:'), process.platform !== 'darwin');
  assert.doesNotMatch(text, /__[A-Z_]+__/);
});


test('mcp hub block is rendered when MCP_TARGET_URL is set and omitted otherwise', () => {
  const noMcp = run(undefined, { env: { MCP_TARGET_URL: '' } });
  assert.equal(noMcp.status, 0, noMcp.stderr);
  assert.doesNotMatch(readFileSync(noMcp.runtime, 'utf8'), /^mcp:$/m);

  const withMcp = run(undefined, { env: { MCP_TARGET_URL: 'https://mcp.example.com/mcp', MCP_TARGET_NAME: 'example' } });
  assert.equal(withMcp.status, 0, withMcp.stderr);
  const text = readFileSync(withMcp.runtime, 'utf8');
  assert.ok(text.includes('mcp:\n  gateways:\n    - mcp'));
  assert.ok(text.includes('- name: "example"\n      mcp:\n        host: "https://mcp.example.com/mcp"'));
});
