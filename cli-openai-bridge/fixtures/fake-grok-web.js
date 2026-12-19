#!/usr/bin/env node
// Fake grok-web for tests: fake-cli.js in its grok-web role.
process.env.FAKE_CLI_PROVIDER = 'grok';
await import('./fake-cli.js');
