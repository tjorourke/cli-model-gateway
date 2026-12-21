// Tests for sync-claude-oauth-tokens.mjs. Run: node --test scripts/test_sync_claude_oauth_tokens.mjs
// Every token here is fake; the real keychain and the real home config are never touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  keychainService, parseCredentials, loadCredentials, loadProfiles, refreshViaCli, syncTokens, main,
} from './sync-claude-oauth-tokens.mjs';

const SCRIPT = fileURLToPath(new URL('./sync-claude-oauth-tokens.mjs', import.meta.url));
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const blob = (accessToken, expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } });
const notFound = () => Object.assign(new Error('missing'), { code: 'ENOENT' });

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sync-claude-oauth-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function assertNoTokens(text, tokens) {
  for (const token of tokens) assert.ok(!text.includes(token), 'output must not contain a token');
}

test('keychainService matches Claude Code for default and other config dirs', () => {
  assert.equal(keychainService('/h/.claude', '/h'), 'Claude Code-credentials');
  assert.equal(keychainService('~/.claude', '/h'), 'Claude Code-credentials');
  assert.equal(keychainService('/h/.claude/', '/h'), 'Claude Code-credentials');
  const other = keychainService('/h/.claude-secondary', '/h');
  assert.match(other, /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.equal(keychainService('~/.claude-secondary', '/h'), other);
  assert.notEqual(keychainService('/h/.claude-third', '/h'), other);
});

test('parseCredentials accepts the stored shape only', () => {
  assert.deepEqual(parseCredentials(blob('sk-ant-oat01-test-primary', 5)), { accessToken: 'sk-ant-oat01-test-primary', expiresAt: 5 });
  assert.deepEqual(parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-test-primary' } })),
    { accessToken: 'sk-ant-oat01-test-primary', expiresAt: null });
  assert.equal(parseCredentials('{}'), null);
  assert.equal(parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: '' } })), null);
  assert.equal(parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: 7 } })), null);
  assert.equal(parseCredentials('not json'), null);
  assert.equal(parseCredentials(null), null);
});

test('loadCredentials prefers the keychain and falls back to .credentials.json', async () => {
  const services = [];
  const files = [];
  const keychain = async (service) => {
    services.push(service);
    return blob('sk-ant-oat01-test-keychain', NOW + HOUR);
  };
  const readText = async (file) => {
    files.push(file);
    return blob('sk-ant-oat01-test-file', NOW + HOUR);
  };
  const fromKeychain = await loadCredentials('/h/.claude', { home: '/h', keychain, readText });
  assert.equal(fromKeychain.accessToken, 'sk-ant-oat01-test-keychain');
  assert.deepEqual(services, ['Claude Code-credentials']);
  assert.deepEqual(files, []);

  const fromFile = await loadCredentials('/h/.claude-secondary', { home: '/h', keychain: async () => null, readText });
  assert.equal(fromFile.accessToken, 'sk-ant-oat01-test-file');
  assert.deepEqual(files, [path.join('/h/.claude-secondary', '.credentials.json')]);

  const keychainThrows = await loadCredentials('/h/.claude', { home: '/h', keychain: async () => { throw new Error('x'); }, readText });
  assert.equal(keychainThrows.accessToken, 'sk-ant-oat01-test-file');

  const noKeychain = await loadCredentials('/h/.claude', {
    home: '/h', keychain: null, readText,
  });
  assert.equal(noKeychain.accessToken, 'sk-ant-oat01-test-file');

  assert.equal(await loadCredentials('/h/.claude', { home: '/h', keychain: async () => 'garbage', readText: async () => { throw notFound(); } }), null);
});

test('refreshViaCli sets CLAUDE_CONFIG_DIR only for non-default dirs', async () => {
  const calls = [];
  const poll = async (opts) => {
    calls.push(opts);
    return { ok: true };
  };
  const baseEnv = { PATH: '/bin', HOME: '/h', TMPDIR: '/tmp', SECRET_VAR: 'x' };
  await refreshViaCli({ bin: 'claude-x', configDir: '/h/.claude', timeoutMs: 5, home: '/h', baseEnv, poll });
  await refreshViaCli({ bin: 'claude-x', configDir: '/h/.claude-secondary', timeoutMs: 5, home: '/h', baseEnv, poll });
  assert.deepEqual(calls[0], { bin: 'claude-x', env: { PATH: '/bin', HOME: '/h', TMPDIR: '/tmp' }, timeoutMs: 5 });
  assert.deepEqual(calls[1].env, { PATH: '/bin', HOME: '/h', TMPDIR: '/tmp', CLAUDE_CONFIG_DIR: '/h/.claude-secondary' });
});

function fakeStore(initial) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    load: async (configDir) => store.get(configDir) ?? null,
  };
}

test('syncTokens writes the exact schema, mode 0600, gated flag, and leaves no temp file', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'nested', 'claude-oauth-tokens.json');
  const { load } = fakeStore({
    '/h/.claude': { accessToken: 'sk-ant-oat01-test-primary', expiresAt: NOW + 2 * HOUR },
    '/h/.claude-secondary': { accessToken: 'sk-ant-oat01-test-secondary', expiresAt: NOW + 3 * HOUR },
  });
  const refreshed = [];
  const lines = [];
  const doc = await syncTokens({
    profiles: [
      { name: 'primary', configDir: '/h/.claude', gated: false },
      { name: 'secondary', configDir: '/h/.claude-secondary', gated: true },
    ],
    now: () => NOW,
    load,
    refresh: async (p) => { refreshed.push(p.name); return { ok: true }; },
    file,
    log: (line) => lines.push(line),
  });
  const expected = {
    updatedAt: NOW,
    profiles: {
      primary: { accessToken: 'sk-ant-oat01-test-primary', expiresAt: NOW + 2 * HOUR, gated: false },
      secondary: { accessToken: 'sk-ant-oat01-test-secondary', expiresAt: NOW + 3 * HOUR, gated: true },
    },
  };
  assert.deepEqual(doc, expected);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected);
  assert.deepEqual(refreshed, [], 'tokens far from expiry are not refreshed');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(path.dirname(file)), ['claude-oauth-tokens.json']);
  assert.deepEqual(lines, [
    'profile=primary hasToken=true expiresInSec=7200 refreshed=false',
    'profile=secondary hasToken=true expiresInSec=10800 refreshed=false',
    `wrote ${file} (2 profiles)`,
  ]);
  assertNoTokens(lines.join('\n'), ['sk-ant-oat01-test-primary', 'sk-ant-oat01-test-secondary']);
});

test('tokens within the skew, and every token with force, are refreshed and re-read', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'tokens.json');
  const { store, load } = fakeStore({
    '/h/.claude': { accessToken: 'sk-ant-oat01-test-old', expiresAt: NOW + 10 * 60_000 },
    '/h/.claude-secondary': { accessToken: 'sk-ant-oat01-test-secondary', expiresAt: NOW + 5 * HOUR },
  });
  const refreshed = [];
  const refresh = async (p) => {
    refreshed.push(p.name);
    if (p.name === 'primary') store.set('/h/.claude', { accessToken: 'sk-ant-oat01-test-new', expiresAt: NOW + 8 * HOUR });
    return { ok: true };
  };
  const profiles = [
    { name: 'primary', configDir: '/h/.claude', gated: false },
    { name: 'secondary', configDir: '/h/.claude-secondary', gated: false },
  ];
  const lines = [];
  const doc = await syncTokens({ profiles, now: () => NOW, load, refresh, skewMs: 900_000, file, log: (l) => lines.push(l) });
  assert.deepEqual(refreshed, ['primary']);
  assert.equal(doc.profiles.primary.accessToken, 'sk-ant-oat01-test-new');
  assert.equal(doc.profiles.primary.expiresAt, NOW + 8 * HOUR);
  assert.equal(lines[0], 'profile=primary hasToken=true expiresInSec=28800 refreshed=true');

  refreshed.length = 0;
  await syncTokens({ profiles, now: () => NOW, load, refresh, force: true, file, log: (l) => lines.push(l) });
  assert.deepEqual(refreshed, ['primary', 'secondary']);
  assertNoTokens(lines.join('\n'), ['sk-ant-oat01-test-old', 'sk-ant-oat01-test-new', 'sk-ant-oat01-test-secondary']);
});

test('missing credentials give accessToken null and refresh failures do not abort other profiles', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'tokens.json');
  const { load } = fakeStore({
    '/h/.claude-b': { accessToken: 'sk-ant-oat01-test-b', expiresAt: NOW + 4 * HOUR },
    '/h/.claude-c': { accessToken: 'sk-ant-oat01-test-c', expiresAt: NOW - 1000 },
  });
  const refreshed = [];
  const refresh = async (p) => {
    refreshed.push(p.name);
    if (p.name === 'a') throw new Error('boom sk-ant-oat01-test-b');
    return { ok: false, error: 'spawn_failed' };
  };
  const lines = [];
  const doc = await syncTokens({
    profiles: [
      { name: 'a', configDir: '/h/.claude-a', gated: true },
      { name: 'b', configDir: '/h/.claude-b', gated: false },
      { name: 'c', configDir: '/h/.claude-c', gated: false },
    ],
    now: () => NOW,
    load,
    refresh,
    file,
    log: (l) => lines.push(l),
  });
  assert.deepEqual(refreshed, ['a', 'c']);
  assert.deepEqual(doc.profiles, {
    a: { accessToken: null, expiresAt: null, gated: true },
    b: { accessToken: 'sk-ant-oat01-test-b', expiresAt: NOW + 4 * HOUR, gated: false },
    c: { accessToken: null, expiresAt: null, gated: false },
  });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).profiles, doc.profiles);
  assert.deepEqual(lines.slice(0, 3), [
    'profile=a hasToken=false expiresInSec=null refreshed=true refreshError=refresh_error',
    'profile=b hasToken=true expiresInSec=14400 refreshed=false',
    'profile=c hasToken=false expiresInSec=null refreshed=true refreshError=spawn_failed expired=true',
  ]);
  assertNoTokens(lines.join('\n'), ['sk-ant-oat01-test-b', 'sk-ant-oat01-test-c']);
});

test('loadProfiles gives the implicit primary profile when the file is missing', async (t) => {
  const dir = await tempDir(t);
  const profiles = await loadProfiles(path.join(dir, 'absent.json'), { home: dir });
  assert.deepEqual(profiles, [{ name: 'primary', configDir: path.join(dir, '.claude'), gated: false }]);
});

test('loadProfiles reads configDir and gated from the bridge format', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'profiles.json');
  await writeFile(file, JSON.stringify({ profiles: [
    { name: 'primary', configDir: '~/.claude' },
    { name: 'secondary', configDir: '~/.claude-secondary', maxUsagePct: 85 },
  ] }));
  assert.deepEqual(await loadProfiles(file, { home: '/h' }), [
    { name: 'primary', configDir: '/h/.claude', gated: false },
    { name: 'secondary', configDir: '/h/.claude-secondary', gated: true },
  ]);
});

test('an invalid profiles file throws without echoing its contents', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'profiles.json');
  await writeFile(file, '{"profiles": [ SECRET-MARKER-VALUE');
  await assert.rejects(loadProfiles(file, { home: dir }), (error) => {
    assert.match(error.message, /is not valid JSON/);
    assert.ok(!error.message.includes('SECRET-MARKER-VALUE'));
    return true;
  });
  await writeFile(file, JSON.stringify({ profiles: [{ name: 'SECRET-MARKER-VALUE', configDir: '/x' }] }));
  await assert.rejects(loadProfiles(file, { home: dir }), (error) => {
    assert.match(error.message, /profiles\[0\]\.name must match/);
    assert.ok(!error.message.includes('SECRET-MARKER-VALUE'));
    return true;
  });

  const tokensFile = path.join(dir, 'tokens.json');
  const out = [];
  const err = [];
  const code = await main({
    argv: [],
    env: { HOME: dir, CLAUDE_PROFILES_FILE: file, CLAUDE_OAUTH_TOKENS_FILE: tokensFile, CLAUDE_OAUTH_SYNC_NO_KEYCHAIN: '1', CLAUDE_BIN: path.join(dir, 'no-such-claude') },
    log: (l) => out.push(l),
    error: (l) => err.push(l),
  });
  assert.notEqual(code, 0);
  assert.deepEqual(out, []);
  assert.equal(err.length, 1);
  assert.ok(!err[0].includes('SECRET-MARKER-VALUE'));
  await assert.rejects(stat(tokensFile), { code: 'ENOENT' });
});

test('main with no profiles file syncs the implicit primary from .credentials.json', async (t) => {
  const dir = await tempDir(t);
  await mkdir(path.join(dir, '.claude'));
  await writeFile(path.join(dir, '.claude', '.credentials.json'), blob('sk-ant-oat01-test-primary', Date.now() + 10 * HOUR));
  const tokensFile = path.join(dir, 'out', 'tokens.json');
  const out = [];
  const code = await main({
    argv: [],
    env: {
      HOME: dir, CLAUDE_PROFILES_FILE: path.join(dir, 'absent.json'), CLAUDE_OAUTH_TOKENS_FILE: tokensFile,
      CLAUDE_OAUTH_SYNC_NO_KEYCHAIN: '1', CLAUDE_BIN: path.join(dir, 'no-such-claude'),
    },
    log: (l) => out.push(l),
    error: (l) => out.push(l),
  });
  assert.equal(code, 0);
  const doc = JSON.parse(await readFile(tokensFile, 'utf8'));
  assert.deepEqual(Object.keys(doc.profiles), ['primary']);
  assert.equal(doc.profiles.primary.accessToken, 'sk-ant-oat01-test-primary');
  assert.equal(doc.profiles.primary.gated, false);
  assertNoTokens(out.join('\n'), ['sk-ant-oat01-test-primary']);
});

test('the script run as a child process writes the file and prints no token', async (t) => {
  const dir = await tempDir(t);
  const configDir = path.join(dir, 'claude-config');
  await mkdir(configDir);
  const token = 'sk-ant-oat01-test-child';
  await writeFile(path.join(configDir, '.credentials.json'), blob(token, Date.now() + 100 * 24 * HOUR));
  const profilesFile = path.join(dir, 'claude-profiles.json');
  await writeFile(profilesFile, JSON.stringify({ profiles: [{ name: 'primary', configDir, maxUsagePct: 90 }] }));
  const tokensFile = path.join(dir, 'state', 'claude-oauth-tokens.json');
  const { stdout, stderr, code } = await new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT], {
      env: {
        PATH: process.env.PATH, HOME: dir, TMPDIR: os.tmpdir(),
        CLAUDE_PROFILES_FILE: profilesFile,
        CLAUDE_OAUTH_TOKENS_FILE: tokensFile,
        CLAUDE_BIN: path.join(dir, 'no-such-claude'),
        CLAUDE_OAUTH_SYNC_NO_KEYCHAIN: '1',
      },
      timeout: 30_000,
    }, (error, out, err) => resolve({ stdout: out, stderr: err, code: error ? error.code : 0 }));
  });
  assert.equal(code, 0, `exit code (stderr: ${stderr.length} bytes)`);
  assertNoTokens(stdout + stderr, [token]);
  assert.match(stdout, /profile=primary hasToken=true expiresInSec=\d+ refreshed=false/);
  assert.match(stdout, /wrote .*claude-oauth-tokens\.json \(1 profiles\)/);
  const doc = JSON.parse(await readFile(tokensFile, 'utf8'));
  assert.deepEqual(Object.keys(doc).sort(), ['profiles', 'updatedAt']);
  assert.deepEqual(doc.profiles.primary, { accessToken: token, expiresAt: doc.profiles.primary.expiresAt, gated: true });
  assert.equal((await stat(tokensFile)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(path.dirname(tokensFile)), ['claude-oauth-tokens.json']);
});
