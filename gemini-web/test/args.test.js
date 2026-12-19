import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, resolvePrompt, UsageError } from "../src/args.js";

test("plain prompt", () => {
  const o = parseArgs(["hello", "world"]);
  assert.equal(o.prompt, "hello world");
  assert.equal(o.command, null);
  assert.equal(o.timeoutSec, 120);
});

test("commands", () => {
  assert.equal(parseArgs(["login"]).command, "login");
  assert.equal(parseArgs(["status"]).command, "status");
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["help"]).help, true);
  assert.throws(() => parseArgs(["status", "extra"]), UsageError);
});

test("a prompt starting with a command word after -- is a prompt", () => {
  const o = parseArgs(["--", "status", "of", "x"]);
  assert.equal(o.command, null);
  assert.equal(o.prompt, "status of x");
});

test("options", () => {
  const o = parseArgs(["--model", "Pro", "--file", "a.pdf", "--file=b.txt", "--json", "--headed", "--timeout", "45", "summarise"]);
  assert.equal(o.model, "pro");
  assert.deepEqual(o.files, ["a.pdf", "b.txt"]);
  assert.equal(o.json, true);
  assert.equal(o.headed, true);
  assert.equal(o.timeoutSec, 45);
  assert.equal(o.prompt, "summarise");
  assert.equal(parseArgs(["--model=thinking", "x"]).model, "thinking");
});

test("bad options", () => {
  assert.throws(() => parseArgs(["--model", "ultra", "x"]), UsageError);
  assert.throws(() => parseArgs(["--timeout", "0", "x"]), UsageError);
  assert.throws(() => parseArgs(["--timeout", "abc", "x"]), UsageError);
  assert.throws(() => parseArgs(["--model"]), UsageError);
  assert.throws(() => parseArgs(["--bogus"]), UsageError);
});

test("stdin handling: positional prompt wins, else piped stdin", () => {
  assert.equal(resolvePrompt(parseArgs(["from", "args"]), "from stdin\n"), "from args");
  assert.equal(resolvePrompt(parseArgs([]), "  from stdin\n"), "from stdin");
  assert.equal(resolvePrompt(parseArgs([]), ""), "");
});
