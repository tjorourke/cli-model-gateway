#!/usr/bin/env node
// Fake gemini-web / claude / codex for tests. It works out which CLI it is
// standing in for from its arguments, and the prompt on stdin may contain a
// [[fake:<scenario>]] directive to select a failure mode.

import { readdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const provider = args[0] === 'exec' ? 'codex' : args.includes('-p') ? 'claude' : 'gemini';
const start = Date.now();

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const scenario = /\[\[fake:([\w-]+)\]\]/.exec(prompt)?.[1] ?? 'ok';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (code, message) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

switch (scenario) {
  case 'ratelimit':
    fail(1, 'Error: You have hit your usage limit. Try again later.');
    break;
  case 'resource-exhausted':
    fail(1, 'Error: 8 RESOURCE_EXHAUSTED');
    break;
  case 'notsignedin':
    fail(3, 'Not signed in. Run: gemini-web login');
    break;
  case 'timeout4':
    fail(4, 'Timed out waiting for the reply');
    break;
  case 'exit3-quota':
    fail(3, 'Daily quota exceeded for this account');
    break;
  case 'crash':
    fail(1, 'Error: failed to launch browser');
    break;
  case 'hang':
    await sleep(60_000);
    break;
  case 'badjson':
    process.stdout.write('this is not json\n');
    process.exit(0);
    break;
  case 'claude-not-logged-in':
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }));
    process.exit(1);
    break;
  case 'claude-limit':
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Claude usage limit reached' }));
    process.exit(0);
    break;
  case 'slow':
    await sleep(250);
    break;
  default:
    break;
}

// Success: the reply is a JSON description of how the fake was invoked.
const outIndex = args.indexOf('-o');
const info = JSON.stringify({
  provider,
  args,
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
  outFile: outIndex >= 0 ? args[outIndex + 1] : null,
  prompt,
  start,
  end: Date.now(),
});

if (provider === 'gemini') {
  const model = args[args.indexOf('--model') + 1];
  process.stdout.write(
    JSON.stringify({ prompt, model, response: info, durationMs: Date.now() - start, timestamp: new Date().toISOString() }),
  );
} else if (provider === 'claude') {
  process.stdout.write(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: info,
      usage: { input_tokens: 11, cache_read_input_tokens: 2, output_tokens: 7 },
    }),
  );
} else {
  process.stdout.write('codex session noise that must be ignored\n');
  writeFileSync(args[outIndex + 1], `${info}\n`);
}
