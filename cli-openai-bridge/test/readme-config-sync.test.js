import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the sanitised README config matches agentgateway.example.yaml byte for byte', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../../agentgateway/agentgateway.example.yaml', import.meta.url));
  const section = readme.match(/<details>\s*<summary>Sample agentgateway config \(sanitised\)<\/summary>([\s\S]*?)<\/details>/);
  assert.ok(section, 'Missing sanitised agentgateway config section');

  const block = section[1].match(/^```yaml\r?\n([\s\S]*?)^```\r?$/m);
  assert.ok(block, 'Missing YAML fence in the sanitised config section');
  assert.deepEqual(Buffer.from(block[1]), example);
});
