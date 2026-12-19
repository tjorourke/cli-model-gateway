import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, UsageError } from "../src/args.js";
import { readSessions, recordSession, removeSession, sameSessionUrl, isSessionUrl } from "../src/sessions.js";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-sess-")), "sessions.json");
const URL1 = "https://enterprise.gemini.google.com/cid/abc/sessions/111";

test("-c/--continue and --session parse", () => {
  assert.equal(parseArgs(["-c", "more"]).continueSession, true);
  assert.equal(parseArgs(["--continue", "more"]).continueSession, true);
  assert.equal(parseArgs(["--session", "smoke", "hi"]).session, "smoke");
  assert.equal(parseArgs(["--session=smoke", "hi"]).session, "smoke");
  assert.equal(parseArgs(["hi"]).continueSession, false);
  assert.equal(parseArgs(["hi"]).session, null);
});

test("--continue and --session are mutually exclusive; --session needs a name", () => {
  assert.throws(() => parseArgs(["-c", "--session", "a", "x"]), UsageError);
  assert.throws(() => parseArgs(["--session"]), UsageError);
  assert.throws(() => parseArgs(["--session", "a", "status"]), UsageError);
});

test("sessions command parsing", () => {
  assert.equal(parseArgs(["sessions"]).sessionsAction, "list");
  assert.equal(parseArgs(["sessions", "--json"]).json, true);
  const rm = parseArgs(["sessions", "rm", "smoke"]);
  assert.equal(rm.sessionsAction, "rm");
  assert.equal(rm.sessionsName, "smoke");
  assert.throws(() => parseArgs(["sessions", "rm"]), UsageError);
  assert.throws(() => parseArgs(["sessions", "drop", "x"]), UsageError);
});

test("sessions store records, reads, removes with mode 0600", () => {
  const f = tmp();
  assert.deepEqual(readSessions(f), { lastSessionUrl: null, lastSession: null, sessions: {} });
  recordSession({ url: URL1, name: "smoke", model: "Auto" }, f);
  let d = readSessions(f);
  assert.equal(d.lastSessionUrl, URL1);
  assert.equal(d.lastSession, "smoke");
  assert.equal(d.sessions.smoke.url, URL1);
  assert.equal(d.sessions.smoke.model, "Auto");
  assert.ok(d.sessions.smoke.updatedAt);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const URL2 = URL1.replace("111", "222");
  recordSession({ url: URL2 }, f);
  d = readSessions(f);
  assert.equal(d.lastSessionUrl, URL2);
  assert.equal(d.lastSession, null);
  assert.equal(d.sessions.smoke.url, URL1);
  recordSession({ url: "https://enterprise.gemini.google.com/cid/abc/" }, f);
  assert.equal(readSessions(f).lastSessionUrl, URL2);
  assert.equal(removeSession("nope", f), false);
  assert.equal(removeSession("smoke", f), true);
  assert.deepEqual(readSessions(f).sessions, {});
});

test("session URL helpers", () => {
  assert.equal(isSessionUrl(URL1), true);
  assert.equal(isSessionUrl("https://enterprise.gemini.google.com/cid/abc/"), false);
  assert.equal(sameSessionUrl(URL1, URL1 + "/"), true);
  assert.equal(sameSessionUrl(URL1, URL1 + "?x=1"), true);
  assert.equal(sameSessionUrl(URL1, URL1.replace("111", "222")), false);
});
