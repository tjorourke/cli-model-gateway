import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, resolvePrompt, shouldReadStdin, UsageError, DEFAULT_TIMEOUT_SEC } from "../src/args.js";

test("plain prompt with defaults", () => {
  const o = parseArgs(["hello", "world"]);
  assert.equal(o.prompt, "hello world");
  assert.equal(o.command, null);
  assert.equal(o.timeoutSec, DEFAULT_TIMEOUT_SEC);
  assert.equal(o.json, false);
  assert.equal(o.headed, false);
  assert.equal(o.daemon, true);
  assert.equal(o.model, null);
});

test("commands", () => {
  assert.equal(parseArgs(["login"]).command, "login");
  assert.equal(parseArgs(["status"]).command, "status");
  assert.equal(parseArgs(["status", "--json"]).json, true);
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["help"]).help, true);
  assert.equal(parseArgs(["--version"]).version, true);
  assert.equal(parseArgs(["-v"]).version, true);
  assert.throws(() => parseArgs(["status", "extra"]), UsageError);
  assert.throws(() => parseArgs(["login", "now"]), UsageError);
});

test("daemon subcommands and --no-daemon", () => {
  assert.equal(parseArgs(["daemon"]).daemonAction, "status");
  assert.equal(parseArgs(["daemon", "start"]).daemonAction, "start");
  assert.equal(parseArgs(["daemon", "stop"]).daemonAction, "stop");
  assert.equal(parseArgs(["daemon", "status"]).daemonAction, "status");
  assert.throws(() => parseArgs(["daemon", "restart"]), UsageError);
  assert.equal(parseArgs(["--no-daemon", "x"]).daemon, false);
});

test("a command word after -- or after other words is a prompt", () => {
  const o = parseArgs(["--", "status", "of", "x"]);
  assert.equal(o.command, null);
  assert.equal(o.prompt, "status of x");
  assert.equal(parseArgs(["what", "is", "login"]).prompt, "what is login");
  assert.equal(parseArgs(["--", "--json"]).prompt, "--json");
});

test("options: --json, --model, --timeout, --headed", () => {
  const o = parseArgs(["--model", "Grok 4", "--json", "--headed", "--timeout", "45", "summarise"]);
  assert.equal(o.model, "Grok 4"); // passed through untouched
  assert.equal(o.json, true);
  assert.equal(o.headed, true);
  assert.equal(o.timeoutSec, 45);
  assert.equal(o.prompt, "summarise");
  assert.equal(parseArgs(["--model=expert", "x"]).model, "expert");
  assert.equal(parseArgs(["--timeout=7.5", "x"]).timeoutSec, 7.5);
  assert.equal(parseArgs(["x", "--json"]).json, true);
});

test("bad and unknown options", () => {
  assert.throws(() => parseArgs(["--timeout", "0", "x"]), UsageError);
  assert.throws(() => parseArgs(["--timeout", "abc", "x"]), UsageError);
  assert.throws(() => parseArgs(["--timeout"]), UsageError);
  assert.throws(() => parseArgs(["--model"]), UsageError);
  assert.throws(() => parseArgs(["--model", "  ", "x"]), UsageError);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option: --bogus/);
  assert.throws(() => parseArgs(["-x", "hi"]), UsageError);
  assert.throws(() => parseArgs(["--file", "a.txt", "hi"]), UsageError);
});

test("stdin decision: only when no prompt argument and stdin is not a TTY", () => {
  assert.equal(shouldReadStdin(parseArgs([]), false), true);
  assert.equal(shouldReadStdin(parseArgs(["--json"]), false), true);
  assert.equal(shouldReadStdin(parseArgs([]), true), false);
  assert.equal(shouldReadStdin(parseArgs(["hi"]), false), false);
  assert.equal(shouldReadStdin(parseArgs(["status"]), false), false);
});

test("prompt source: positional prompt wins, else piped stdin", () => {
  assert.equal(resolvePrompt(parseArgs(["from", "args"]), "from stdin\n"), "from args");
  assert.equal(resolvePrompt(parseArgs([]), "  from stdin\n"), "from stdin");
  assert.equal(resolvePrompt(parseArgs([]), ""), "");
});
