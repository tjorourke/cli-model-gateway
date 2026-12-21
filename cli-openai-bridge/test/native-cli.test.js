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
// Option 1: stock Solo Enterprise for agentgateway with no custom plugin. Claude Code
// sends its own subscription login, and the anthropic-oauth-* models forward it.
for (const variant of ['agentgateway', 'agentgateway.no-openrouter']) {
  const text = readFileSync(new URL('../../agentgateway/' + variant + '.yaml', import.meta.url), 'utf8');
  const blocks = new Map(text.split(/^    - name: /m).slice(1).map(entry => {
    const [name, ...lines] = entry.split('\n');
    return [name, lines.join('\n')];
  }));
  const targets = name => [...blocks.get(name).matchAll(/- model: (\S+)/g)].map(match => match[1]);

  test(variant + ': no plugin, no gateway-owned Claude accounts and no internal auth headers', () => {
    assert.doesNotMatch(text, /plugins:|subscription-router|gw-claude-|x-agw-claude|__PLUGIN_SO__/);
  });

  for (const [tier, family] of Object.entries({ low: 'haiku', medium: 'sonnet', high: 'opus', 'super-high': 'fable' })) {
    test(variant + ': oauth-tools-' + tier + ' passes the client login to Anthropic, then Vertex AI or OpenRouter', () => {
      const chain = targets('oauth-tools-' + tier);
      assert.equal(chain[0], 'anthropic-oauth-' + family);
      const backend = blocks.get(chain[0]);
      assert.match(backend, /provider: anthropic/);
      // Direct to Anthropic with the client's own credential: no baseUrl and no apiKey.
      assert.doesNotMatch(backend, /^ *baseUrl:|^ *apiKey:|requestTransformation:/m);
      assert.match(backend, /response.code == 429 \|\| response.code >= 500/);
      for (const name of chain.slice(1)) assert.match(blocks.get(name), /provider: (vertex|openrouter)/);
      if (!variant.endsWith('no-openrouter')) {
        assert.ok(chain.slice(1).some(name => /provider: openrouter/.test(blocks.get(name))));
      }
      const responses = 'responses-' + tier;
      if (variant.endsWith('no-openrouter')) {
        assert.ok(!blocks.has(responses));
      } else {
        assert.ok(targets(responses).length);
        for (const name of targets(responses)) assert.match(blocks.get(name), /provider: openrouter/);
      }
    });
  }

  test(variant + ': auto and claude-auto use adaptive routing over concrete models', () => {
    for (const name of ['auto', 'claude-auto']) {
      const block = blocks.get(name);
      assert.ok(block, name);
      assert.match(block, /routing:\n {8}auto:\n/);
      const models = targets(name);
      assert.ok(models.length >= 2, name);
      for (const model of models) assert.ok(blocks.has(model), name + ' target ' + model + ' must be an llm.models entry');
    }
    for (const model of targets('claude-auto')) assert.match(blocks.get(model), /provider: anthropic/);
  });

  test(variant + ': native Anthropic model IDs pass straight through', () => {
    for (const name of ['"claude-haiku-*"', '"claude-sonnet-*"', '"claude-opus-*"', '"claude-fable-*"']) {
      assert.ok(blocks.has(name), name);
      assert.match(blocks.get(name), /provider: anthropic/);
      assert.doesNotMatch(blocks.get(name), /apiKey/);
    }
  });
}
