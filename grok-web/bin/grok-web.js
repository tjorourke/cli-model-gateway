#!/usr/bin/env node
import { main } from "../src/cli.js";

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code ?? 0;
    // A stuck browser handle must never keep a finished command alive.
    setTimeout(() => process.exit(process.exitCode), 5000).unref();
  },
  (err) => { process.stderr.write("grok-web: " + (err && err.stack ? err.stack : err) + "\n"); process.exitCode = 1; },
);
