#!/usr/bin/env node
import { main } from "../src/cli.js";

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code ?? 0; },
  (err) => { process.stderr.write("gemini-web: " + (err && err.stack ? err.stack : err) + "\n"); process.exitCode = 1; },
);
