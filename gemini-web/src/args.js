// CLI argument parsing and help text for gemini-web.

export const MODES = ["fast", "thinking", "pro", "auto", "neon", "hydrogen", "carbon"];
export const DEFAULT_TIMEOUT_SEC = 120;

export const HELP = `gemini-web - drive gemini.google.com from the terminal

Usage:
  gemini-web login                     Open a browser window to sign in once (profile: ~/.gemini-web-profile/)
  gemini-web [options] "your prompt"   Send a prompt and print the reply
  echo "your prompt" | gemini-web      Read the prompt from stdin when piped
  gemini-web -c "follow-up"            Continue the current session (multi-turn) on the warm daemon tab
  gemini-web --session NAME "prompt"   Continue (or start and save) a named session
  gemini-web sessions [--json]         List saved named sessions
  gemini-web sessions rm NAME          Forget a saved named session
  gemini-web status                    Show profile presence, daemon state and prompt counts from the usage log
  gemini-web daemon start|stop|status  Manage the warm background daemon (kept running by normal prompts)
  gemini-web --help                    Show this help
  gemini-web --version                 Show the version

Options:
  --model <mode>               fast|thinking|pro, or auto|neon|hydrogen|carbon (enterprise Gemini).
                               fast/thinking/pro map to Hydrogen/Neon/Carbon there; falls back to the current mode
  --file <path>                Attach a file to the prompt (repeatable)
  --json                       Print JSON: { prompt, model, activeMode, response, durationMs, timestamp }
                               activeMode is the mode read from the page, or null if it could not be read
  --headed                     Show the browser window (default is headless)
  --timeout <sec>              Seconds to wait for the reply (default 120)
  --no-daemon                  Run one-shot in a fresh browser instead of the warm daemon
  -c, --continue               Continue the current/most recent session instead of starting a fresh task
  --session <name>             Use a named session saved in ~/.gemini-web-cli/sessions.json
  -h, --help                   Show this help
  -v, --version                Show the version

Exit codes: 0 ok, 1 error, 2 usage error, 3 not signed in, 4 timed out.
`;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = {
    command: null,
    promptParts: [],
    model: null,
    files: [],
    json: false,
    headed: false,
    daemon: true,
    daemonAction: null,
    continueSession: false,
    session: null,
    sessionsAction: null,
    sessionsName: null,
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
        case "-c": case "--continue": opts.continueSession = true; break;
        case "--session": {
          const n = value().trim();
          if (!n) throw new UsageError("--session needs a name");
          opts.session = n;
          break;
        }
        case "--model": {
          const m = value().toLowerCase();
          if (!MODES.includes(m)) throw new UsageError("--model must be one of: " + MODES.join(", "));
          opts.model = m;
          break;
        }
        case "--file": opts.files.push(value()); break;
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
    if (!endOfFlags && opts.command === null && opts.promptParts.length === 0 && ["login", "status", "help", "daemon", "sessions"].includes(a)) {
      opts.command = a;
      continue;
    }
    opts.promptParts.push(a);
  }
  if (opts.command === "help") opts.help = true;
  if (opts.command === "daemon") {
    const action = (opts.promptParts.shift() || "status").toLowerCase();
    if (action === "run") opts.daemonAction = "run";
    else if (!["start", "stop", "status"].includes(action)) throw new UsageError("daemon action must be one of: start, stop, status");
    else opts.daemonAction = action;
  }
  if (opts.command === "sessions") {
    if (opts.promptParts.length) {
      if (opts.promptParts[0] !== "rm" || opts.promptParts.length !== 2) throw new UsageError("usage: gemini-web sessions [--json] | gemini-web sessions rm <name>");
      opts.sessionsAction = "rm";
      opts.sessionsName = opts.promptParts[1];
      opts.promptParts = [];
    } else opts.sessionsAction = "list";
  }
  if (opts.continueSession && opts.session) throw new UsageError("--continue and --session cannot be used together");
  if (opts.command && (opts.continueSession || opts.session)) throw new UsageError("--continue/--session only apply to prompts");
  if (opts.command && opts.promptParts.length) throw new UsageError("'" + opts.command + "' does not take a prompt");
  opts.prompt = opts.promptParts.join(" ").trim();
  return opts;
}

// Decide where the prompt comes from: positional words win, otherwise piped stdin.
export function resolvePrompt(opts, stdinText) {
  if (opts.prompt) return opts.prompt;
  return (stdinText || "").trim();
}
