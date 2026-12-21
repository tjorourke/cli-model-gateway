// Reads a Claude account's OAuth credentials the way Claude Code stores them: the macOS
// keychain item "Claude Code-credentials" (plus "-<first 8 hex of sha256(configDir)>" for a
// non-default CLAUDE_CONFIG_DIR) or <configDir>/.credentials.json. Tokens stay in memory:
// nothing here logs or returns them except as the value handed to the request header.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const expandHome = (dir, home = os.homedir()) => (dir === '~' ? home : dir.startsWith('~/') ? path.join(home, dir.slice(2)) : dir);

export function keychainService(configDir, home = os.homedir()) {
  const dir = path.resolve(expandHome(configDir, home));
  if (dir === path.join(home, '.claude')) return 'Claude Code-credentials';
  return `Claude Code-credentials-${createHash('sha256').update(dir).digest('hex').slice(0, 8)}`;
}

function readKeychain(service) {
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', service, '-w'], { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Parse the stored blob into { accessToken, expiresAt } or null. */
export function parseCredentials(text) {
  try {
    const oauth = JSON.parse(text)?.claudeAiOauth;
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return null;
    return { accessToken: oauth.accessToken, expiresAt: Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null };
  } catch {
    return null;
  }
}

export async function loadCredentials(configDir, { home = os.homedir(), keychain = readKeychain, readText = (f) => readFile(f, 'utf8') } = {}) {
  if (process.platform === 'darwin' || keychain !== readKeychain) {
    const fromKeychain = parseCredentials(await keychain(keychainService(configDir, home)));
    if (fromKeychain) return fromKeychain;
  }
  try {
    return parseCredentials(await readText(path.join(path.resolve(expandHome(configDir, home)), '.credentials.json')));
  } catch {
    return null;
  }
}
