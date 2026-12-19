// CLI argument parsing and help text for grok-web.

export const DEFAULT_TIMEOUT_SEC = 120;
export const COMMANDS = ["login", "status", "help", "daemon"];

export const HELP = `grok-web - drive grok.com from the terminal

Usage:
  grok-web login                     Open a browser window to sign in and clear any Cloudflare check
  grok-web [options] "your prompt"   Send a prompt and print the reply
  echo "your prompt" | grok-web      Read the prompt from stdin when piped
  grok-web status [--json]           Show profile presence, auth state, daemon state and usage count
  grok-web daemon start|stop|status  Manage the warm background browser (kept running by normal prompts)
  grok-web --help                    Show this help
  grok-web --version                 Show the version

Options:
  --model <name>     Pick a model in the grok.com model picker (best effort; if it is not
                     offered, the current model is kept and a note goes to stderr)
  --json             Print one JSON object: {"ok":true,"response":"...","model":"...","durationMs":N}
                     Errors: {"ok":false,"error":"<code>","reason":"..."}
  --timeout <sec>    Seconds to wait for the reply (default ${DEFAULT_TIMEOUT_SEC})
  --headed           Show the browser window (default is headless; implies --no-daemon)
  --no-daemon        Run one-shot in a fresh browser instead of the warm daemon
  -h, --help         Show this help
  -v, --version      Show the version

State lives in ~/.grok-web-cli (override with GROK_WEB_HOME): profile/, auth-state.json, usage.jsonl.

Exit codes: 0 ok, 1 error, 2 usage error, 4 timed out, 41 re-login required (run 'grok-web login').
`;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = {
    command: null,
    promptParts: [],
    model: null,
    json: false,
    headed: false,
    daemon: true,
    daemonAction: null,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    help: false,
    version: false,
  };
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!endOfFlags && a === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && a.startsWith("-") && a !== "-") {
      let name = a;
      let inline = null;
      const eq = a.indexOf("=");
      if (a.startsWith("--") && eq > 2) { name = a.slice(0, eq); inline = a.slice(eq + 1); }
      const value = () => {
        if (inline !== null) return inline;
        if (i + 1 >= argv.length) throw new UsageError(name + " needs a value");
        return argv[++i];
      };
      switch (name) {
        case "-h": case "--help": opts.help = true; break;
        case "-v": case "--version": opts.version = true; break;
        case "--json": opts.json = true; break;
        case "--headed": opts.headed = true; break;
        case "--no-daemon": opts.daemon = false; break;
        case "--model": {
          const m = value().trim();
          if (!m) throw new UsageError("--model needs a name");
          opts.model = m;
          break;
        }
        case "--timeout": {
          const t = Number(value());
          if (!Number.isFinite(t) || t <= 0) throw new UsageError("--timeout must be a positive number of seconds");
          opts.timeoutSec = t;
          break;
        }
        default: throw new UsageError("Unknown option: " + a);
      }
      continue;
    }
    if (!endOfFlags && opts.command === null && opts.promptParts.length === 0 && COMMANDS.includes(a)) {
      opts.command = a;
      continue;
    }
    opts.promptParts.push(a);
  }
  if (opts.command === "help") opts.help = true;
  if (opts.command === "daemon") {
    const action = (opts.promptParts.shift() || "status").toLowerCase();
    // "run" is internal: the detached daemon process itself.
    if (!["start", "stop", "status", "run"].includes(action)) throw new UsageError("daemon action must be one of: start, stop, status");
    opts.daemonAction = action;
  }
  if (opts.command && opts.promptParts.length) throw new UsageError("'" + opts.command + "' does not take a prompt");
  opts.prompt = opts.promptParts.join(" ").trim();
  return opts;
}

// stdin is read only when no prompt was given as an argument and stdin is piped (not a TTY).
export function shouldReadStdin(opts, stdinIsTTY) {
  return !opts.command && !opts.prompt && !stdinIsTTY;
}

// Decide where the prompt comes from: positional words win, otherwise piped stdin.
export function resolvePrompt(opts, stdinText) {
  if (opts.prompt) return opts.prompt;
  return (stdinText || "").trim();
}
