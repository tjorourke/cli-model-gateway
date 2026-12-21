#!/usr/bin/env node
// sync-claude-oauth-tokens: copies each Claude profile's OAuth access token from where Claude
// Code stores it on the host (the macOS keychain, or <configDir>/.credentials.json) into one
// JSON file that the gateway container can read.
//
// The gateway's subscription-router plugin reads that file inside the container and injects
// the matching profile's token into requests for Anthropic models. This script, run on a
// timer (launchd StartInterval), is the only host component of that path: it has no HTTP
// server and opens no port.
//
// Profiles come from the same claude-profiles.json the bridge uses (CLAUDE_PROFILES_FILE,
// default ~/.config/agentgateway/claude-profiles.json). With no file there is one implicit,
// ungated profile "primary" using ~/.claude. An invalid file is an error: nothing is written.
//
// A token that is missing or expires within REFRESH_SKEW_MS (default 15 minutes), or every
// token when --force is given, is renewed by asking the CLI for a zero-token usage reading
// (which makes it refresh a stale access token) and then reading the credentials again.
//
// Output file (CLAUDE_OAUTH_TOKENS_FILE, default ~/.config/agentgateway/claude-oauth-tokens.json),
// written atomically with mode 0600:
//   {"updatedAt": <ms>, "profiles": {"<name>": {"accessToken": <string|null>,
//                                              "expiresAt": <ms|null>, "gated": <boolean>}}}
// A profile without a usable token is listed with accessToken and expiresAt null.
//
// Other settings: CLAUDE_BIN (default "claude"), CLAUDE_USAGE_TIMEOUT_MS (default 30000),
// CLAUDE_OAUTH_SYNC_NO_KEYCHAIN=1 (read only .credentials.json, never the keychain).
//
// Tokens never reach stdout or stderr: the log carries only profile names, whether a token is
// present, its remaining lifetime and refresh outcomes.

import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseProfiles, pollUsage } from '../cli-openai-bridge/src/profiles.js';

export const DEFAULT_REFRESH_SKEW_MS = 900_000;
export const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
export const DEFAULT_PROFILES_FILE = '~/.config/agentgateway/claude-profiles.json';
export const DEFAULT_TOKENS_FILE = '~/.config/agentgateway/claude-oauth-tokens.json';

export const expandHome = (dir, home = os.homedir()) => (dir === '~' ? home : dir.startsWith('~/') ? path.join(home, dir.slice(2)) : dir);

/** Keychain service name Claude Code uses for a config dir. */
export function keychainService(configDir, home = os.homedir()) {
  const dir = path.resolve(expandHome(configDir, home));
  if (dir === path.join(home, '.claude')) return 'Claude Code-credentials';
  return `Claude Code-credentials-${createHash('sha256').update(dir).digest('hex').slice(0, 8)}`;
}

/** The keychain item's secret, or null. Its output is only ever parsed, never logged. */
export function readKeychain(service) {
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

/**
 * Credentials for a config dir: the keychain first, then <configDir>/.credentials.json.
 * `keychain` defaults to the macOS keychain on darwin; pass null to skip the keychain.
 */
export async function loadCredentials(configDir, {
  home = os.homedir(),
  keychain = process.platform === 'darwin' ? readKeychain : null,
  readText = (file) => readFile(file, 'utf8'),
} = {}) {
  if (keychain) {
    try {
      const fromKeychain = parseCredentials(await keychain(keychainService(configDir, home)));
      if (fromKeychain) return fromKeychain;
    } catch {
      // Fall through to the file.
    }
  }
  try {
    return parseCredentials(await readText(path.join(path.resolve(expandHome(configDir, home)), '.credentials.json')));
  } catch {
    return null;
  }
}

/**
 * The profile list from the profiles file. A missing file gives the implicit primary
 * profile; anything else that is wrong throws an Error naming the problem (never the
 * file's contents).
 */
export async function loadProfiles(file, { home = os.homedir(), readText = (f) => readFile(f, 'utf8') } = {}) {
  let text;
  try {
    text = await readText(file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return [{ name: 'primary', configDir: path.join(home, '.claude'), gated: false }];
    }
    throw new Error(`claude profiles file ${file} cannot be read (${error?.code ?? 'unknown error'})`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // The parser's message can quote the file, so it is not passed on.
    throw new Error(`claude profiles file ${file} is invalid: is not valid JSON`);
  }
  try {
    return parseProfiles(data, home).map(({ name, configDir, gated }) => ({ name, configDir, gated }));
  } catch (error) {
    throw new Error(`claude profiles file ${file} is invalid: ${error.message}`);
  }
}

/** Ask the CLI for a zero-token usage reading, which makes it refresh a stale access token. */
export function refreshViaCli({ bin = 'claude', configDir, timeoutMs = DEFAULT_USAGE_TIMEOUT_MS, home = os.homedir(), baseEnv = process.env, poll = pollUsage }) {
  const { PATH, HOME, TMPDIR } = baseEnv;
  const env = { PATH, HOME, TMPDIR };
  if (path.resolve(configDir) !== path.join(home, '.claude')) env.CLAUDE_CONFIG_DIR = configDir;
  return poll({ bin, env, timeoutMs });
}

/** Write `text` to `file` via a 0600 temp file in the same dir and a rename. */
export async function writeFileAtomic(file, text) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(tmp, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, file);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/**
 * Read (and if needed refresh) every profile's token and write the tokens file.
 *   profiles  [{ name, configDir, gated }]
 *   load      configDir -> { accessToken, expiresAt } | null
 *   refresh   profile -> { ok, error? } (pollUsage shape); may also throw
 *   log       one-line logger for safe status lines
 * Returns the document that was written.
 */
export async function syncTokens({
  profiles, now = Date.now, load = loadCredentials, refresh, skewMs = DEFAULT_REFRESH_SKEW_MS, force = false, file, log = console.log,
}) {
  const safeLoad = async (configDir) => {
    try {
      return await load(configDir);
    } catch {
      return null;
    }
  };
  const out = {};
  for (const profile of profiles) {
    let creds = await safeLoad(profile.configDir);
    let refreshed = false;
    let refreshError = null;
    const stale = !creds || (creds.expiresAt != null && creds.expiresAt - now() <= skewMs);
    if (force || stale) {
      refreshed = true;
      try {
        const result = await refresh(profile);
        if (!result?.ok) refreshError = typeof result?.error === 'string' && /^[a-z_]+$/.test(result.error) ? result.error : 'refresh_failed';
      } catch {
        refreshError = 'refresh_error';
      }
      // The CLI may have renewed the token even when its usage reading failed.
      creds = await safeLoad(profile.configDir);
    }
    const expired = Boolean(creds && creds.expiresAt != null && creds.expiresAt <= now());
    const usable = creds && !expired ? creds : null;
    out[profile.name] = {
      accessToken: usable ? usable.accessToken : null,
      expiresAt: usable ? usable.expiresAt : null,
      gated: Boolean(profile.gated),
    };
    const expiresInSec = usable?.expiresAt != null ? Math.round((usable.expiresAt - now()) / 1000) : null;
    let line = `profile=${profile.name} hasToken=${Boolean(usable)} expiresInSec=${expiresInSec} refreshed=${refreshed}`;
    if (refreshError) line += ` refreshError=${refreshError}`;
    if (expired) line += ' expired=true';
    log(line);
  }
  const document = { updatedAt: now(), profiles: out };
  await writeFileAtomic(file, `${JSON.stringify(document, null, 2)}\n`);
  log(`wrote ${file} (${profiles.length} profiles)`);
  return document;
}

function positiveInt(value, fallback, { allowZero = false } = {}) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && (n > 0 || (allowZero && n === 0)) ? n : fallback;
}

/** Command-line entry point. Returns the process exit code. */
export async function main({
  argv = process.argv.slice(2), env = process.env,
  log = (line) => console.log(`${new Date().toISOString()} ${line}`),
  error = (line) => console.error(`${new Date().toISOString()} ${line}`),
} = {}) {
  const unknown = argv.filter((arg) => arg !== '--force');
  if (unknown.length) {
    error(`unknown argument(s); usage: sync-claude-oauth-tokens.mjs [--force]`);
    return 2;
  }
  const force = argv.includes('--force');
  const home = env.HOME || os.homedir();
  const profilesFile = path.resolve(expandHome(env.CLAUDE_PROFILES_FILE || DEFAULT_PROFILES_FILE, home));
  const tokensFile = path.resolve(expandHome(env.CLAUDE_OAUTH_TOKENS_FILE || DEFAULT_TOKENS_FILE, home));
  const skewMs = positiveInt(env.REFRESH_SKEW_MS, DEFAULT_REFRESH_SKEW_MS, { allowZero: true });
  const timeoutMs = positiveInt(env.CLAUDE_USAGE_TIMEOUT_MS, DEFAULT_USAGE_TIMEOUT_MS);
  const bin = env.CLAUDE_BIN || 'claude';
  const noKeychain = env.CLAUDE_OAUTH_SYNC_NO_KEYCHAIN === '1';

  let profiles;
  try {
    profiles = await loadProfiles(profilesFile, { home });
  } catch (e) {
    error(e.message);
    return 2;
  }
  const keychainOpt = noKeychain ? { keychain: null } : {};
  try {
    await syncTokens({
      profiles,
      load: (configDir) => loadCredentials(configDir, { home, ...keychainOpt }),
      refresh: (profile) => refreshViaCli({ bin, configDir: profile.configDir, timeoutMs, home, baseEnv: env }),
      skewMs,
      force,
      file: tokensFile,
      log,
    });
  } catch (e) {
    error(`cannot write ${tokensFile} (${e?.code ?? 'unknown error'})`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
