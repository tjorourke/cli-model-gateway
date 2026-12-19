// Claude account profiles: which CLAUDE_CONFIG_DIR each /claude/<name>/... route uses,
// and the optional zero-token usage gate that closes a profile before it runs into its
// subscription limits.
//
// Profiles file (CLAUDE_PROFILES_FILE, default ~/.config/agentgateway/claude-profiles.json):
//   {"profiles":[{"name":"primary","configDir":"~/.claude"},
//                {"name":"secondary","configDir":"~/.claude-secondary","maxUsagePct":85}]}
//
// - No file: one ungated profile "primary" whose CLI runs with the inherited environment,
//   exactly as before profiles existed.
// - An invalid file closes every Claude route (503 claude_profiles_invalid): failing over
//   is safer than quietly sending requests to an account the file did not ask for.
// - The file is re-read when its mtime, size or inode changes (checked on each Claude
//   request), so edits need no restart.
//
// Usage gate (profiles with maxUsagePct): the bridge asks the CLI for the account's
// usage through the stream-json control protocol (initialize, then get_usage), which
// makes no model call. A profile is open only while the latest poll succeeded, is fresh,
// and both the five-hour and the seven-day utilization are below maxUsagePct.

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { statSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { runCli } from './cli.js';
import { unavailable } from './errors.js';

export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
// "profiles" is the status path (/claude/profiles/status); "v1" would read like the
// unprefixed /claude/v1/... routes.
export const RESERVED_NAMES = ['profiles', 'v1'];
export const DEFAULT_POLL_INTERVAL_SEC = 600;
export const MIN_STALE_SEC = 1800;
export const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
// After a failed poll, try again sooner than the normal interval.
export const RETRY_AFTER_FAILURE_SEC = 60;
const PROFILE_KEYS = ['name', 'configDir', 'maxUsagePct', 'blockOverage', 'pollIntervalSec'];

// The recorded control protocol (Claude Code 2.1.x). Only these flags are used.
export const USAGE_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'];
export const USAGE_INPUT =
  `${JSON.stringify({ type: 'control_request', request_id: 'init1', request: { subtype: 'initialize' } })}\n` +
  `${JSON.stringify({ type: 'control_request', request_id: 'u1', request: { subtype: 'get_usage', skip_behaviors: true } })}\n`;

/** Expand a leading "~" or "~/" to `home`. Other paths are returned unchanged. */
export function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

/**
 * Validate the parsed profiles file. Returns the normalized profile list or throws an
 * Error whose message names the problem (never the file's contents).
 */
export function parseProfiles(data, home) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('top level must be an object');
  for (const key of Object.keys(data)) if (key !== 'profiles') throw new Error(`unknown top-level key "${key}"`);
  if (!Array.isArray(data.profiles) || data.profiles.length === 0) throw new Error('"profiles" must be a non-empty array');
  const seen = new Set();
  return data.profiles.map((entry, index) => {
    const where = `profiles[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${where} must be an object`);
    // Unknown keys are refused: a misspelled maxUsagePct must not silently ungate a profile.
    for (const key of Object.keys(entry)) if (!PROFILE_KEYS.includes(key)) throw new Error(`${where} has unknown key "${key}"`);
    const { name, configDir, maxUsagePct, blockOverage, pollIntervalSec } = entry;
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`${where}.name must match ${NAME_RE}`);
    if (RESERVED_NAMES.includes(name)) throw new Error(`${where}.name "${name}" is reserved`);
    if (seen.has(name)) throw new Error(`profile name "${name}" is used twice`);
    seen.add(name);
    if (typeof configDir !== 'string' || configDir.trim() === '') throw new Error(`${where}.configDir must be a non-empty string`);
    const dir = path.resolve(expandHome(configDir, home));
    const gated = maxUsagePct !== undefined;
    if (gated && (typeof maxUsagePct !== 'number' || !Number.isFinite(maxUsagePct) || maxUsagePct < 0 || maxUsagePct > 100)) {
      throw new Error(`${where}.maxUsagePct must be a number from 0 to 100`);
    }
    if (blockOverage !== undefined && typeof blockOverage !== 'boolean') throw new Error(`${where}.blockOverage must be a boolean`);
    if (pollIntervalSec !== undefined && (typeof pollIntervalSec !== 'number' || !Number.isFinite(pollIntervalSec) || pollIntervalSec <= 0)) {
      throw new Error(`${where}.pollIntervalSec must be a positive number`);
    }
    // The gate settings mean nothing without a cap; refusing them avoids a false sense of protection.
    if (!gated && (blockOverage !== undefined || pollIntervalSec !== undefined)) {
      throw new Error(`${where}: blockOverage and pollIntervalSec need maxUsagePct`);
    }
    return {
      name,
      configDir: dir,
      gated,
      maxUsagePct: gated ? maxUsagePct : null,
      blockOverage: gated ? blockOverage ?? true : false,
      pollIntervalSec: pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC,
      implicit: false,
    };
  });
}

/**
 * Pick the usage reading out of the get_usage control response payload. Returns
 * { fiveHourPct, sevenDayPct, extraUsageEnabled } or null for any unexpected shape.
 */
export function parseUsage(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.rate_limits_available !== true) return null;
  const limits = payload.rate_limits;
  if (!limits || typeof limits !== 'object') return null;
  const five = limits.five_hour?.utilization;
  const seven = limits.seven_day?.utilization;
  if (typeof five !== 'number' || !Number.isFinite(five) || typeof seven !== 'number' || !Number.isFinite(seven)) return null;
  const extra = limits.extra_usage?.is_enabled;
  return { fiveHourPct: five, sevenDayPct: seven, extraUsageEnabled: typeof extra === 'boolean' ? extra : null };
}

/**
 * Run one get_usage poll. Resolves (never rejects) with
 * { ok: true, reading } or { ok: false, error } where error is a short fixed string.
 */
export async function pollUsage({ bin, env, timeoutMs = DEFAULT_USAGE_TIMEOUT_MS, run = runCli }) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cli-openai-bridge-usage-'));
  try {
    const cwd = path.join(scratch, 'cwd');
    await mkdir(cwd);
    const stop = new AbortController();
    let buffered = '';
    let response;
    const onStdout = (chunk) => {
      if (response) return;
      buffered += chunk.toString('utf8');
      let newline;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message?.type === 'control_response' && message.response?.request_id === 'u1') {
          response = message.response;
          // Got the answer: stop the CLI (SIGTERM to its group, SIGKILL after the grace period).
          stop.abort();
          return;
        }
      }
    };
    const result = await run({
      bin, args: USAGE_ARGS, input: USAGE_INPUT, cwd, env, timeoutMs, signal: stop.signal, onStdout, maxOutputBytes: 1024 * 1024,
    });
    // A final line without a newline.
    if (!response && buffered) onStdout(Buffer.from('\n'));
    if (!response) {
      if (result.spawnError) return { ok: false, error: 'spawn_failed' };
      if (result.timedOut) return { ok: false, error: 'timeout' };
      if (result.overflow) return { ok: false, error: 'output_too_large' };
      return { ok: false, error: 'no_usage_response' };
    }
    if (response.subtype !== 'success') return { ok: false, error: 'usage_request_failed' };
    const reading = parseUsage(response.response);
    if (!reading) return { ok: false, error: 'usage_unavailable' };
    return { ok: true, reading };
  } catch {
    return { ok: false, error: 'poll_error' };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The profiles of one bridge. Options:
 *   env    settings (CLAUDE_PROFILES_FILE, CLAUDE_BIN, CLAUDE_USAGE_TIMEOUT_MS, HOME)
 *   now    clock (ms)
 *   log    one-line logger
 *   childBaseEnv  environment the CLI children start from (default process.env)
 */
export class Profiles {
  constructor({ env = process.env, now = Date.now, log = console.log, childBaseEnv = process.env, poll = pollUsage } = {}) {
    this.env = env;
    this.now = now;
    this.log = log;
    this.childBaseEnv = childBaseEnv;
    this.poll = poll;
    this.home = env.HOME || homedir();
    this.file = env.CLAUDE_PROFILES_FILE
      ? path.resolve(expandHome(env.CLAUDE_PROFILES_FILE, this.home))
      : path.join(this.home, '.config', 'agentgateway', 'claude-profiles.json');
    this.defaultConfigDir = path.join(this.home, '.claude');
    const timeout = Number.parseInt(env.CLAUDE_USAGE_TIMEOUT_MS ?? '', 10);
    this.usageTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_USAGE_TIMEOUT_MS;
    this.bin = env.CLAUDE_BIN || 'claude';
    this.stamp = undefined;
    this.list = [];
    this.invalid = null;
    this.states = new Map();
    this.stopped = false;
    this.refresh();
  }

  /** Re-read the profiles file if it changed (or appeared, or disappeared). */
  refresh() {
    let stat = null;
    let statError = null;
    try {
      stat = statSync(this.file);
    } catch (error) {
      // Only "no such file" means there is no file. Anything else (EACCES, ELOOP, EIO, ...)
      // leaves the file's contents unknown, so it is treated as an invalid file (fail closed)
      // rather than as the ungated implicit primary.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') statError = error?.code ?? 'unknown error';
    }
    const stamp = stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : statError ? `error:${statError}` : 'missing';
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    let list;
    let invalid = null;
    if (statError) {
      invalid = `cannot be checked (${statError})`;
      list = [];
    } else if (!stat) {
      list = [{
        name: 'primary', configDir: this.defaultConfigDir, gated: false, maxUsagePct: null,
        blockOverage: false, pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC, implicit: true,
      }];
    } else {
      try {
        let data;
        try {
          data = JSON.parse(readFileSync(this.file, 'utf8'));
        } catch (error) {
          // The parser's message can quote the file, so it is not passed on.
          throw new Error(error?.code ? `cannot be read (${error.code})` : 'is not valid JSON');
        }
        list = parseProfiles(data, this.home);
      } catch (error) {
        invalid = error.message;
        list = [];
      }
    }
    if (invalid) this.log(`${new Date().toISOString()} claude profiles file ${this.file} is invalid, all Claude routes answer 503: ${invalid}`);
    else if (stat) this.log(`${new Date().toISOString()} claude profiles loaded: ${list.map((p) => `${p.name}${p.gated ? ' (gated)' : ''}`).join(', ')}`);
    this.invalid = invalid;
    this.applyList(list);
  }

  applyList(list) {
    const old = this.states;
    this.states = new Map();
    for (const profile of list) {
      const key = JSON.stringify([profile.configDir, profile.maxUsagePct, profile.blockOverage, profile.pollIntervalSec]);
      const previous = old.get(profile.name);
      if (previous && previous.key === key) {
        previous.profile = profile;
        this.states.set(profile.name, previous);
        old.delete(profile.name);
      } else {
        this.states.set(profile.name, {
          key, profile, lastPoll: null, reading: null, trip: null, inFlight: null, timer: null, wasOpen: undefined,
        });
      }
    }
    for (const state of old.values()) {
      clearTimeout(state.timer);
      state.retired = true;
    }
    this.list = list;
    if (!this.stopped) for (const state of this.states.values()) if (state.profile.gated && !state.timer && !state.inFlight) this.startPoll(state);
  }

  stop() {
    this.stopped = true;
    for (const state of this.states.values()) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  /** The profile for `name` (undefined: the first one). Throws 503 when there is none. */
  resolve(name) {
    this.refresh();
    if (this.invalid) {
      throw unavailable('The Claude profiles file is invalid; see the bridge log', 'claude_profiles_invalid');
    }
    const profile = name === undefined ? this.list[0] : this.list.find((p) => p.name === name);
    if (!profile) throw unavailable(`Claude profile "${name}" is not configured`, 'claude_profile_not_configured');
    return profile;
  }

  /**
   * Environment for the profile's CLI children, or undefined to inherit as before.
   * A profile whose configDir is the CLI's own default (~/.claude) runs without
   * CLAUDE_CONFIG_DIR: Claude Code may key other state (its global config file, the
   * stored login) on whether the variable is set at all, so setting it to the default
   * could make an existing login invisible.
   */
  childEnv(profile) {
    if (profile.implicit) return undefined;
    if (profile.configDir === this.defaultConfigDir) {
      const { CLAUDE_CONFIG_DIR: _drop, ...rest } = this.childBaseEnv;
      return rest;
    }
    return { ...this.childBaseEnv, CLAUDE_CONFIG_DIR: profile.configDir };
  }

  scheduleNext(state, failed) {
    if (this.stopped || state.retired || !state.profile.gated) return;
    clearTimeout(state.timer);
    const sec = failed ? Math.min(state.profile.pollIntervalSec, RETRY_AFTER_FAILURE_SEC) : state.profile.pollIntervalSec;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.startPoll(state);
    }, sec * 1000);
    state.timer.unref?.();
  }

  /** Start a poll unless one is already running. Returns the in-flight promise. */
  startPoll(state) {
    if (state.inFlight) return state.inFlight;
    const startedAt = this.now();
    state.inFlight = (async () => {
      const outcome = await this.poll({ bin: this.bin, env: this.childEnv(state.profile), timeoutMs: this.usageTimeoutMs });
      const at = this.now();
      state.lastPoll = { ok: outcome.ok, at, error: outcome.ok ? null : outcome.error };
      if (outcome.ok) {
        state.reading = { ...outcome.reading, at };
        const cap = state.profile.maxUsagePct;
        // A trip from a live request ends with the first poll that started after it and shows usage under the cap.
        if (state.trip && startedAt >= state.trip.at && outcome.reading.fiveHourPct < cap && outcome.reading.sevenDayPct < cap) {
          state.trip = null;
        }
      }
      state.inFlight = null;
      this.noteTransition(state);
      this.scheduleNext(state, !outcome.ok);
    })();
    return state.inFlight;
  }

  /** Log a line when a gated profile opens or closes. */
  noteTransition(state) {
    if (state.retired) return;
    const verdict = this.evaluate(state);
    if (verdict.open !== state.wasOpen) {
      state.wasOpen = verdict.open;
      this.log(
        `${new Date().toISOString()} claude profile ${state.profile.name} ${verdict.open ? 'open' : `closed (${verdict.code}: ${verdict.reason})`}`,
      );
    }
  }

  /** { open, code, reason } for a profile's current state. */
  evaluate(state) {
    const p = state.profile;
    if (!p.gated) return { open: true, code: null, reason: null };
    const closed = (code, reason) => ({ open: false, code, reason });
    if (!state.lastPoll) return closed('claude_usage_unavailable', 'no usage reading yet');
    if (!state.lastPoll.ok) return closed('claude_usage_unavailable', `last usage poll failed (${state.lastPoll.error})`);
    const maxAgeMs = Math.max(p.pollIntervalSec * 3, MIN_STALE_SEC) * 1000;
    if (!state.reading || this.now() - state.reading.at > maxAgeMs) return closed('claude_usage_unavailable', 'usage reading is stale');
    if (state.reading.fiveHourPct >= p.maxUsagePct) {
      return closed('claude_profile_gated', `five-hour usage ${state.reading.fiveHourPct}% >= ${p.maxUsagePct}%`);
    }
    if (state.reading.sevenDayPct >= p.maxUsagePct) {
      return closed('claude_profile_gated', `seven-day usage ${state.reading.sevenDayPct}% >= ${p.maxUsagePct}%`);
    }
    if (state.trip) return closed('claude_profile_gated', state.trip.reason);
    return { open: true, code: null, reason: null };
  }

  /**
   * Throw 503 unless the profile is open; otherwise return its current definition, which
   * is what the CLI has to run with. Synchronous: never polls. The file is re-checked
   * first, because a request may have waited (first poll, queue) since it was resolved:
   * an invalid file, a profile that is gone, or a profile now defined differently are
   * judged as they are now, never by the definition the request started with.
   */
  check(profile) {
    this.refresh();
    if (this.invalid) {
      throw unavailable('The Claude profiles file is invalid; see the bridge log', 'claude_profiles_invalid');
    }
    const state = this.states.get(profile.name);
    if (!state) throw unavailable(`Claude profile "${profile.name}" is not configured`, 'claude_profile_not_configured');
    const current = state.profile;
    const verdict = this.evaluate(state);
    if (!verdict.open) throw unavailable(`Claude profile "${current.name}" is closed: ${verdict.reason}`, verdict.code);
    return current;
  }

  /** Like check, but first waits for a poll when the profile has never been polled. */
  async admit(profile) {
    const state = this.states.get(profile.name);
    if (state && state.profile.gated && !state.lastPoll) await this.startPoll(state);
    return this.check(profile);
  }

  /** A rate_limit_event from a live request of this profile. */
  onRateLimit(profile, info) {
    const state = this.states.get(profile.name);
    if (!state || !profile.gated || !profile.blockOverage) return;
    if (info?.isUsingOverage === true && !state.trip) {
      state.trip = { at: this.now(), reason: 'a live request reported overage use' };
      this.noteTransition(state);
    }
  }

  /** Read-only status of every profile. No paths, emails, account ids or tokens. */
  status() {
    this.refresh();
    if (this.invalid) return null;
    return this.list.map((profile) => {
      const state = this.states.get(profile.name);
      const verdict = this.evaluate(state);
      const reading = profile.gated ? state.reading : null;
      return {
        name: profile.name,
        gated: profile.gated,
        maxUsagePct: profile.maxUsagePct,
        open: verdict.open,
        reason: verdict.code,
        detail: verdict.reason,
        fiveHourPct: reading?.fiveHourPct ?? null,
        sevenDayPct: reading?.sevenDayPct ?? null,
        overage: profile.gated
          ? { blocked: profile.blockOverage, extraUsageEnabled: reading?.extraUsageEnabled ?? null, inUse: Boolean(state.trip) }
          : null,
        lastPolledAt: profile.gated && state.lastPoll ? new Date(state.lastPoll.at).toISOString() : null,
        lastPollOk: profile.gated && state.lastPoll ? state.lastPoll.ok : null,
        lastGoodReadingAt: reading ? new Date(reading.at).toISOString() : null,
      };
    });
  }
}
