import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runCli } from '../src/cli.js';

test('bridge children and usage polls do not inherit the client gateway', async () => {
  const blocked = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_CUSTOM_HEADERS'];
  const env = Object.fromEntries(blocked.map(key => [key, 'gateway']));
  env.CLAUDE_CONFIG_DIR = 'profile';
  const result = await runCli({
    bin: process.execPath,
    args: ['-e', `if (${JSON.stringify(blocked)}.some(key => key in process.env)
      || process.env.CLAUDE_CONFIG_DIR !== 'profile') process.exit(1)`],
    input: '', env, timeoutMs: 5000,
  });
  assert.equal(result.code, 0);
  assert.ok(blocked.every(key => env[key] === 'gateway'));
});

for (const variant of ['agentgateway', 'agentgateway.no-openrouter']) {
  const text = readFileSync(new URL(`../../agentgateway/${variant}.yaml`, import.meta.url), 'utf8');
  const blocks = new Map(text.split(/^    - name: /m).slice(1).map(entry => {
    const [name, ...lines] = entry.split('\n');
    return [name, lines.join('\n')];
  }));
  const INTERNAL = 'x-agw-claude-primary-auth, x-agw-claude-secondary-auth';
  const targets = name => [...blocks.get(name).matchAll(/- model: (\S+)/g)].map(match => match[1]);
  for (const [tier, family] of Object.entries({ low: 'haiku', medium: 'sonnet', high: 'opus', 'super-high': 'fable' })) {
    test(`${variant}: ${tier} native CLI targets cannot call either CLI through the bridge`, () => {
      const chain = targets(`oauth-tools-${tier}`);
      const accounts = ['primary', 'secondary'];
      assert.deepEqual(chain.slice(0, 2), accounts.map(name => `gw-claude-${name}-${family}`));
      for (const [i, account] of accounts.entries()) {
        const backend = blocks.get(chain[i]);
        assert.match(backend, /provider: anthropic/);
        // Direct to Anthropic: no baseUrl, and the token comes from the plugin's internal header.
        assert.doesNotMatch(backend, /baseUrl/);
        assert.ok(backend.includes(`authorization: 'request.headers["x-agw-claude-${account}-auth"]'`));
        assert.ok(backend.includes(`remove: [${INTERNAL}]`));
        assert.doesNotMatch(backend, /requestHeaders:/);
        assert.match(backend, /response.code == 429 \|\| response.code >= 500/);
      }
      for (const name of chain.slice(2)) assert.match(blocks.get(name), /provider: (vertex|openrouter)/);
      const secondary = targets(`oauth-tools-secondary-${tier}`);
      assert.deepEqual(secondary, [`gw-claude-secondary-${family}`, ...chain.slice(2)]);
      const responses = `responses-${tier}`;
      if (variant.endsWith('no-openrouter')) {
        assert.ok(!blocks.has(responses));
      } else {
        assert.ok(targets(responses).length);
        for (const name of targets(responses)) assert.match(blocks.get(name), /provider: openrouter/);
      }
    });
  }

  test(`${variant}: only gateway-owned Claude models can read the internal auth headers`, () => {
    assert.doesNotMatch(text, /:18782/);
    const models = text.slice(text.indexOf('\n  models:\n'), text.indexOf('\n  virtualModels:\n'));
    const names = [...models.matchAll(/^    - name: (\S+)$/gm)].map(match => match[1]);
    assert.ok(names.length > 8);
    for (const name of names) {
      const block = blocks.get(name);
      if (name.startsWith('gw-claude-')) {
        assert.match(block, /requestTransformation:/, name);
      } else {
        assert.ok(block.includes(`requestHeaders:\n        remove: [${INTERNAL}]`), name);
        assert.doesNotMatch(block, /x-agw-claude-[a-z]+-auth"\]/, name);
      }
    }
  });
}
