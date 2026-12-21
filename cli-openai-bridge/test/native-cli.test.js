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
  const targets = name => [...blocks.get(name).matchAll(/- model: (\S+)/g)].map(match => match[1]);
  for (const [tier, family] of Object.entries({ low: 'haiku', medium: 'sonnet', high: 'opus', 'super-high': 'fable' })) {
    test(`${variant}: ${tier} native CLI targets cannot call either CLI through the bridge`, () => {
      const chain = targets(`oauth-tools-${tier}`);
      const accounts = ['primary', 'secondary'];
      assert.deepEqual(chain.slice(0, 2), accounts.map(name => `gw-claude-${name}-${family}`));
      for (const [i, account] of accounts.entries()) {
        const backend = blocks.get(chain[i]);
        assert.match(backend, /provider: anthropic/);
        assert.ok(backend.includes(`:18782/${account}/v1`));
        assert.match(backend, /response.code == 429 \|\| response.code >= 500/);
      }
      for (const name of chain.slice(2)) assert.match(blocks.get(name), /provider: (vertex|openrouter)/);
      const responses = `responses-${tier}`;
      if (variant.endsWith('no-openrouter')) {
        assert.ok(!blocks.has(responses));
      } else {
        assert.ok(targets(responses).length);
        for (const name of targets(responses)) assert.match(blocks.get(name), /provider: openrouter/);
      }
    });
  }
}
