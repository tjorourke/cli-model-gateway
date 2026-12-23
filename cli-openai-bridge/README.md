# cli-openai-bridge

A small OpenAI-compatible HTTP bridge. Each chat completion request is run through a local CLI (`gemini-web`, `claude`, `codex` or `grok-web`) and the reply is returned as OpenAI-format JSON. It uses only the Node.js standard library (Node 20 or later, no npm dependencies).

It is meant to sit behind agentgateway, which handles failover between vendors. The bridge only maps CLI failures to the status codes that trigger failover (429 and 5xx).

## Running

```sh
npm start          # node src/server.js, listens on 127.0.0.1:18780
```

```sh
curl -s http://127.0.0.1:18780/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"Hello"}]}'
```

## Endpoints

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/healthz` | `{"status":"ok","models":[...]}` |
| GET | `/v1/models` | OpenAI model list, all models |
| GET | `/<provider>/v1/models` | Models of one provider |
| POST | `/v1/chat/completions` | `model` is required |
| POST | `/<provider>/v1/chat/completions` | `model` is optional, see below |
| GET | `/claude/<profile>/v1/models` | Claude models, for a configured Claude profile |
| POST | `/claude/<profile>/v1/chat/completions` | As `/claude/v1/...`, run under that profile's account |
| GET | `/claude/profiles/status` | Read-only state of every Claude profile and its usage gate |

`<provider>` is `gemini`, `claude`, `codex` or `grok`. `<profile>` is the name of a Claude profile (see [Claude profiles](#claude-profiles-and-the-usage-gate)); `/claude/v1/...`, and `claude-*` models on `/v1/...`, use the first profile.

With `"stream": true` the reply is sent as server-sent events: one chunk holding the full text, one final chunk with `finish_reason: "stop"`, then `data: [DONE]`. The CLI has always finished by then, so errors are returned as ordinary JSON with a non-200 status, never as SSE.

## Model names

Model names are case-insensitive.

| Model | Command |
| --- | --- |
| `gemini-carbon` | `gemini-web --model carbon --json` |
| `gemini-neon` | `gemini-web --model neon --json` |
| `gemini-hydrogen` | `gemini-web --model hydrogen --json` |
| `claude-opus` | `claude -p --model opus --output-format json --tools "" --no-session-persistence` |
| `claude-sonnet` | as above with `--model sonnet` |
| `claude-fable` | as above with `--model fable` |
| `claude-fable-5-2` | as above with `--model claude-fable-5-2` (a fixed model ID) |
| `claude-opus-5-6` | as above with `--model claude-opus-5-6` (a fixed model ID, used by the gateway's `super-high` tier) |
| `claude-sonnet-5-6` | as above with `--model claude-sonnet-5-6` (a fixed model ID) |
| `codex-astra` | `codex exec --skip-git-repo-check --ephemeral -s read-only -m gpt-6.3-astra -o <tmpfile> -` |
| `grok-web-expert` | `grok-web --model Expert --json` |
| `grok-web-fast` | `grok-web --model Fast --json` |

Tier aliases: `high`, `medium` and `low`. `super-high` is a tier of the gateway only, not a bridge alias: the gateway sends it to the bridge as `claude-opus-5-6`.

| Path | `high` | `medium` | `low` | model missing or `*` |
| --- | --- | --- | --- | --- |
| `/v1/...` | `gemini-carbon` | `gemini-neon` | `gemini-hydrogen` | 400 (missing), 404 (`*`) |
| `/gemini/v1/...` | `gemini-carbon` | `gemini-neon` | `gemini-hydrogen` | `gemini-neon` |
| `/claude/v1/...` | `claude-opus` | `claude-sonnet` | `claude-sonnet` | `claude-sonnet` |
| `/codex/v1/...` | `codex-astra` | `codex-astra` | `codex-astra` | `codex-astra` |
| `/grok/v1/...` | `grok-web-expert` | `grok-web-expert` | `grok-web-fast` | `grok-web-expert` |

Using a provider path with a model of a different provider returns 400. The tier tables live in `src/models.js`.

## How a request is run

- The messages are flattened into one plain-text prompt: system and developer messages first, then every other message in order, each labelled by role (`System:`, `User:`, `Assistant:`) and separated by blank lines. Only text parts of array content are used.
- The prompt is written to the CLI's stdin. The CLI is started with `child_process.spawn` without a shell, in an empty temporary directory that is removed afterwards.
- Each CLI runs in its own process group. On a timeout, a client disconnect or bridge shutdown the whole group gets SIGTERM, then SIGKILL after a short grace period, so descendants of the CLI are stopped too. The shared `gemini-web` and `grok-web` daemons are detached from the client's group and are never killed by the bridge. A descendant that keeps the output pipes open cannot hold up the reply.
- On SIGTERM or SIGINT the bridge stops accepting connections, stops the running CLIs and exits. If the bridge exits in any other way (an uncaught exception, for example), the process groups of the CLIs still running are killed synchronously on the way out. Only a SIGKILL of the bridge itself can leave a CLI behind.
- `claude` runs with `--tools ""` and `--strict-mcp-config` (without `--mcp-config`), so it has no built-in tools and loads no MCP server from your user or project settings. `codex exec` runs with `-s read-only` and `--ignore-user-config`, so `~/.codex/config.toml` (including any MCP servers in it) is not loaded while the login in `~/.codex` is still used. Note that codex can still read files and run read-only commands as your user.
- `gemini-web` calls are serialised (one browser profile), and so are `grok-web` calls, independently of `gemini-web`. `claude` and `codex` calls share a concurrency limit. Each of the three has a waiting queue of at most `BRIDGE_MAX_QUEUE` requests; when it is full the bridge answers 503 `bridge_busy`. A queued request whose client disconnects is dropped straight away. The `BRIDGE_TIMEOUT_MS` deadline starts when the request arrives: a request leaving the queue gives its CLI only the time that is left, and one whose deadline has already passed gets 503 `bridge_busy` without the CLI being run.
- stdout and stderr of a CLI are each capped at 8 MiB. Beyond that the CLI is stopped and the bridge answers 503 `cli_output_too_large`.
- `gemini-web` keeps its current mode when the requested one cannot be selected, and reports the mode it read from the page in the `activeMode` field of its JSON (null when it could not be read). The bridge checks that field against the requested tier (`carbon`, `neon`, `hydrogen`, or the equivalent consumer labels Pro, Thinking, Fast) and answers 503 `gemini_model_mismatch` when it differs or is null, so that agentgateway fails over instead of returning a mislabelled answer. For an older `gemini-web` that does not report `activeMode`, the `model` field is checked as before.
- `gemini-web` is called with `--timeout 100`, so it gives up on a slow reply by itself (exit 4, 503 `cli_timeout`) before the bridge's 120 second limit.
- `grok-web` is called with `--model Expert` or `--model Fast` on every request, because the model chosen in the grok.com picker persists in the browser profile between prompts, and with `--json --timeout 100`. Its JSON is `{"ok":true,"response":"...","model":"...","durationMs":N}` or `{"ok":false,"error":"<code>","reason":"..."}`. `model` is the picker label that `grok-web` read from the page (the requested name when it could not be read); if it names another model the bridge answers 503 `grok_model_mismatch`.
- Token usage is taken from the CLI output when present (claude), otherwise it is reported as zeros.

## Claude profiles and the usage gate

A Claude profile is one Claude account, identified by the config directory its login lives in. Profiles are read from `CLAUDE_PROFILES_FILE` (default `~/.config/agentgateway/claude-profiles.json`; a leading `~` is expanded). `../claude-profiles.example.json` is an example:

```json
{"profiles":[
  {"name":"primary","configDir":"~/.claude"},
  {"name":"secondary","configDir":"~/.claude-secondary","maxUsagePct":85,"blockOverage":true,"pollIntervalSec":600}
]}
```

| Field | Meaning |
| --- | --- |
| `name` | Required. Matches `^[a-z0-9][a-z0-9-]*$`, unique. `profiles` and `v1` are reserved |
| `configDir` | Required. The account's Claude config directory; the CLI runs with `CLAUDE_CONFIG_DIR` set to it (expanded). Sign in once with `CLAUDE_CONFIG_DIR=~/.claude-secondary claude` |
| `maxUsagePct` | Optional, 0 to 100. Turns on the usage gate for this profile |
| `blockOverage` | Optional, default `true` when `maxUsagePct` is set. Close the profile when a live request reports overage use |
| `pollIntervalSec` | Optional, positive, default 600. How often the usage is polled |

- No file (the path does not exist): a single ungated profile `primary` and the CLI runs with the bridge's environment unchanged (including any `CLAUDE_CONFIG_DIR` it has), exactly as without profiles. Any other error checking the path (for example `EACCES`) counts as an invalid file, not as a missing one.
- A profile whose `configDir` is the CLI's default `~/.claude` runs without `CLAUDE_CONFIG_DIR` (it is removed rather than set), because Claude Code may key its global config file and stored login on whether the variable is set at all; setting it to the default could hide an existing login.
- An invalid file (bad JSON, unknown keys, a bad name or value, `blockOverage` or `pollIntervalSec` without `maxUsagePct`) is logged in one line, without its contents, and every Claude route (`/claude/...`, and `claude-*` models on `/v1/...`) answers 503 `claude_profiles_invalid` until it is fixed. The bridge fails closed instead of quietly using the default account, and agentgateway fails over.
- The file is checked on every Claude request and re-read when its mtime, size or inode changes, so edits need no restart. A profile whose settings did not change keeps its usage reading.
- `/claude/<name>/...` for a name that is not configured answers 503 `claude_profile_not_configured`, so agentgateway fails over past it.

### Usage gate

For a profile with `maxUsagePct`, the bridge reads the account's usage without a model call: it starts `claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config` with the profile's `CLAUDE_CONFIG_DIR` in an empty scratch directory and its own process group, writes an `initialize` and a `get_usage` control request (`skip_behaviors: true`) to stdin, and stops the process group (SIGTERM, then SIGKILL) as soon as the `get_usage` answer arrives, or after `CLAUDE_USAGE_TIMEOUT_MS`. It polls at start-up, every `pollIntervalSec` (60 seconds after a failed poll, if that is sooner), and on the first request when there is no result yet; only one poll per profile runs at a time.

The profile is open only if all of these hold; otherwise its requests get 503 before the CLI runs:

| Condition | Error code when it fails |
| --- | --- |
| The latest poll succeeded: the `get_usage` control response arrived before the CLI was stopped, `rate_limits_available` is `true`, and `rate_limits.five_hour.utilization` and `rate_limits.seven_day.utilization` are numbers (0 to 100). Any other shape counts as a failure, since `get_usage` is experimental | `claude_usage_unavailable` |
| The last good reading is at most `max(3 x pollIntervalSec, 1800)` seconds old | `claude_usage_unavailable` |
| Five-hour and seven-day utilization are both below `maxUsagePct` | `claude_profile_gated` |
| With `blockOverage`: no live request of this profile has reported `isUsingOverage: true` since the last poll that showed usage under the cap | `claude_profile_gated` |

Requests of a gated profile run with `--output-format stream-json --verbose` instead of `--output-format json`, so the bridge can read the `rate_limit_event` lines (`rate_limit_info.isUsingOverage`) next to the result. The request that reports overage still gets its answer; the profile closes for the requests after it and stays closed until a poll that started after the trip shows both windows under the cap. The live event's `unifiedWindows` values are fractions (0 to 1) and are not used. Ungated profiles keep `--output-format json` and are never blocked. The gate is checked before a request is queued and again just before its CLI starts; the second check re-reads the file and judges the profile as it is defined then (an invalid file, a removed profile or a profile that is now gated and closed gets its 503), and the CLI runs with that definition. `rate_limit_event` lines also count when the run then times out, is stopped or produces too much output. A client that disconnects while its request waits (for the first poll or in the queue) gets no CLI run. The model list (`/claude/<name>/v1/models`) is not gated.

`GET /claude/profiles/status` answers `{"profiles":[...]}` with, per profile: `name`, `gated`, `maxUsagePct`, `open`, `reason` (the error code a request would get, or null), `detail`, `fiveHourPct`, `sevenDayPct`, `overage` (`blocked`, `extraUsageEnabled` from `rate_limits.extra_usage.is_enabled`, `inUse`), `lastPolledAt`, `lastPollOk` and `lastGoodReadingAt`. It contains no paths, emails, account ids or tokens, never starts a poll, and answers 503 `claude_profiles_invalid` when the file is invalid. The bridge also logs one line whenever a gated profile opens or closes.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `BRIDGE_PORT` | `18780` | Listening port. `0` binds an ephemeral port; the start-up line logs the port actually bound. Anything that is not a port stops the bridge at start-up |
| `BRIDGE_HOST` | `127.0.0.1` | Listening host. Non-loopback hosts are refused unless `BRIDGE_ALLOW_NONLOOPBACK=1` |
| `BRIDGE_ALLOW_NONLOOPBACK` | unset | Set to `1` to allow a non-loopback `BRIDGE_HOST` |
| `BRIDGE_TIMEOUT_MS` | `120000` | Fixed per-request deadline for browser CLIs (`gemini-web`, `grok-web`), counted from arrival including queue time. When explicitly set, overrides the hard cap for every provider. Keep below agentgateway's `backendRequestTimeout` (870s) |
| `BRIDGE_IDLE_TIMEOUT_MS` | `180000` | Activity-resetting idle timeout for `claude` and `codex` requests: every stdout/stderr chunk resets the timer, so long reasoning runs finish while a silent hang still fails over with 503 |
| `BRIDGE_MAX_TIMEOUT_MS` | `840000` | Hard maximum cap for `claude` and `codex` requests (alias: `BRIDGE_HEAVY_TIMEOUT_MS`), safely below agentgateway's `backendRequestTimeout` (870s) and `requestTimeout` (900s) |
| `BRIDGE_MAX_CONCURRENT` | `4` | Maximum concurrent `claude` and `codex` runs |
| `BRIDGE_MAX_QUEUE` | `32` | Maximum waiting requests per queue (one for `gemini-web`, one for `grok-web`, one shared by `claude` and `codex`). `0` means no waiting: a request that cannot start at once gets 503 `bridge_busy` |
| `BRIDGE_CAPS` | unset (off) | Local caps, for example `gemini-carbon=10/5h,gemini-neon=30/5h,gemini-hydrogen=100/5h`. Units: `s`, `m`, `h`, `d` |
| `BRIDGE_CAPS_STATE` | `~/.cli-openai-bridge/caps.json` | State file for the caps |
| `GEMINI_WEB_BIN` | `gemini-web` | Binary name or path, resolved via `PATH` |
| `CLAUDE_BIN` | `claude` | Binary name or path |
| `CLAUDE_PROFILES_FILE` | `~/.config/agentgateway/claude-profiles.json` | Claude profiles, see above. Missing file: one ungated profile `primary` |
| `CLAUDE_USAGE_TIMEOUT_MS` | `30000` | Time limit of one usage poll |
| `CODEX_BIN` | `codex` | Binary name or path |
| `GROK_WEB_BIN` | `grok-web` | Binary name or path, resolved via `PATH` |

Caps are a sliding window per model. When a cap is exceeded the bridge returns 429 without calling the CLI. A slot is taken immediately before the CLI is dispatched, after the request has left the queue, so a request that is dropped while waiting costs nothing.

Cap acquisitions are persisted to `BRIDGE_CAPS_STATE` so that a restart does not reset the windows. The file is replaced atomically (temporary file, then rename) with mode 0600, and its directory is created with mode 0700. Unexpired entries are reloaded at startup; a missing or corrupt file simply means no history.

`BRIDGE_CAPS` is validated at startup and the bridge refuses to start, with a message naming the entry, if a model name is unknown (use bridge model names, not tier aliases), a model is listed twice, the window is zero, or a number is not a plain safe integer. A count of `0` is allowed and blocks the model locally.

## Errors

Errors use the OpenAI shape `{"error":{"message":"...","type":"...","code":"..."}}`.

| Status | When |
| --- | --- |
| 400 | Invalid JSON, missing or empty `messages`, missing `model` on `/v1/...`, model belongs to another provider |
| 404 | Unknown path, or unknown model (`code: "model_not_found"`) |
| 405 | Wrong method on a known path |
| 499 | The client disconnected before the reply (client_closed), while queued or while the CLI ran. Not a 5xx, so agentgateway does not treat the backend as unhealthy |
| 429 | The CLI reported a rate limit, quota or usage limit, or a local cap was exceeded |
| 503 | Claude profile not configured (`claude_profile_not_configured`), closed by its usage gate (`claude_profile_gated`, `claude_usage_unavailable`) or an invalid profiles file (`claude_profiles_invalid`); not signed in, binary missing, timeout, browser launch failure, too much output (`cli_output_too_large`), full queue or deadline passed while queued (`bridge_busy`), wrong Gemini model (`gemini_model_mismatch`), wrong Grok model (`grok_model_mismatch`), grok.com needing a new login (`grok_relogin_required`) or any other CLI failure |

A failure is classified as 429 only from the CLI's stderr and from structured error fields of its JSON (the `result` of a `claude` reply with `is_error`), never from answer text on stdout. Besides the usual wording (rate limit, quota, usage limit, too many requests), a numeric `429` and `resource_exhausted` or `RESOURCE_EXHAUSTED` count as rate limits.

`gemini-web` exit codes 3 (not signed in) and 4 (timed out) give 503 unless stderr shows a rate limit, in which case 429 wins.

`grok-web` exit code 41, or `"error":"relogin_required"` in its JSON, means that grok.com is signed out, has no browser profile yet or shows a Cloudflare check. The bridge answers 503 `grok_relogin_required`, so agentgateway treats the target as unhealthy and fails over until someone runs `grok-web login`. Exit code 4 (timed out) gives 503 `cli_timeout`, and any other failure 503 `cli_error`. The `reason` in the JSON is not echoed.

CLI output is used only to classify a failure. It is never echoed in a response or written to the log. The log is one line per request: time, method, path, model, status and duration.

## agentgateway config and tier aliases

`../agentgateway/agentgateway.yaml` is a config for standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2 that sits in front of the bridge. It defines three loopback gateways:

| Gateway | Address | Purpose |
| --- | --- | --- |
| `cli` | `127.0.0.1:18790` | LLM proxy, serves the usual OpenAI paths such as `POST /v1/chat/completions`, and the Anthropic Messages API (`POST /v1/messages`) |
| `ui` | `127.0.0.1:18791` | Dedicated gateway for the enterprise UI |
| `mcp` | `127.0.0.1:18792` | Optional native MCP hub (`/mcp` and `/sse`), added only when MCP targets are configured |

The UI's Analytics and Logs pages are backed by a SQLite database at `~/.config/agentgateway/data.db` (`config.database.url`). The licence key is read from `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` in the environment and is never stored in the config file.

Clients ask for a tier instead of a bridge model:

| Alias | Tried in order |
| --- | --- |
| `super-high` | `claude-primary-fable`, `claude-secondary-fable` (both Claude Opus, `claude-opus-5-6`), `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-opus-5.6` (`or-super-high-fable`), OpenRouter `google/gemini-4-carbon` (`or-super-high-gemini`), `grok-web-expert` |
| `high` | `gemini-carbon`, `claude-primary-opus`, `claude-secondary-opus`, `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-opus-5.6`, `grok-web-expert` |
| `medium` | `gemini-neon`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-sonnet-5` (`vertex-sonnet`, optional), OpenRouter `anthropic/claude-sonnet-5.6`, `grok-web-expert` |
| `low` | `gemini-hydrogen`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-haiku-4-5` (`vertex-haiku`, optional), Vertex `google/gemini-2.5-flash` (`vertex-gemini-flash`, optional), OpenRouter `anthropic/claude-sonnet-5.6`, `grok-web-expert` |
| `grok` | `grok-web-expert`, OpenRouter `x-ai/grok-4.7` |

Each alias is a virtual model with failover routing. A single 429 or 5xx from a target evicts it for 900 seconds (`consecutiveFailures: 1`; the same as the request timeout, so a failed target is not tried again within one request), and the retry policy (15 retries after the first attempt, on 429, 500, 502, 503 and 504) sends the same request to the next target, so one cold request can cascade through all eight targets of the longest tier (`low`) with a 1 second `retry.backoff` so the eviction is in place before the retry picks a target. The backend timeout is 870 seconds per attempt, above the bridge's 840 second hard cap for `claude` and `codex` (which are otherwise stopped after 180 seconds without output) and its 120 second deadline for `gemini-web` and `grok-web`, and the request timeout is 900 seconds across all retries. The Vertex AI targets are optional: `run-agentgateway.sh` leaves them out unless `VERTEX_CLAUDE_PROJECT` or `VERTEX_GEMINI_PROJECT` is set (see the README in the repository root). The admin and stats listeners are bound to `127.0.0.1:15000` and `127.0.0.1:15020`.

`grok` asks for Grok explicitly: `grok-web-expert` first, then OpenRouter `x-ai/grok-4.7` (the internal model `or-grok`). One more model can be requested directly and goes straight to OpenRouter: `image` (`google/gemini-nano-banana-3`). The bridge models themselves are internal, so they are reachable only through the aliases. `super-high` is the flagship tier for planning, hard debugging and review: it starts with Claude Opus 5.6 (`claude-opus-5-6`) on both Claude accounts and not with Gemini. The `*-fable` names of these targets are historical. `claude-primary-*` and `claude-secondary-*` send `claude-opus`, `claude-sonnet` or `claude-opus-5-6` to the bridge's `/claude/primary/v1` and `/claude/secondary/v1` profile paths; the older `claude-opus`, `claude-sonnet` and `claude-fable` entries (path `/claude/v1`, the first profile) are still defined but no tier uses them.

The OpenRouter models read `OPENROUTER_API_KEY` from the environment of the agentgateway process. The bridge needs no key. Rate limits are not set in this file.

`../agentgateway/agentgateway.no-openrouter.yaml` is the same configuration without the OpenRouter models and failover targets: the tiers end `codex-astra`, `grok-web-expert`, and `grok` routes to `grok-web-expert` only. It is generated by `node ../agentgateway/scripts/generate-no-openrouter.mjs` (`--check` reports whether it is up to date) and is used when no OpenRouter key is configured.

Both files set `config.modelCatalog` to `../agentgateway/costs-local-zero.json` (as `__REPO_DIR__/agentgateway/costs-local-zero.json`), an overlay on the built-in cost catalog that gives the bridge models (including the six Claude profile models), under provider `custom`, input and output rates of 0.

The configs use the placeholders `__HOME__` and `__REPO_DIR__` in place of absolute paths, so agentgateway cannot load them as they are. `run-agentgateway.sh` renders the chosen config and starts agentgateway with the result:

```sh
../agentgateway/scripts/run-agentgateway.sh
```

## Running under launchd

`../launchd/` holds templates (`<label>.plist.template`) for two macOS LaunchAgents that start at login and are restarted if they exit (`RunAtLoad` and `KeepAlive`). The templates use the placeholders `__HOME__`, `__REPO_DIR__`, `__NODE_BIN__` and `__NODE_DIR__`. `scripts/install-macos.sh` replaces them with your home directory, the checkout root and the Node.js path, and writes the rendered plists to `~/Library/LaunchAgents`.

| Agent | Runs | Log |
| --- | --- | --- |
| `local.subscription-model-gateway.bridge` | `node cli-openai-bridge/src/server.js` on `127.0.0.1:18780` (`/opt/homebrew/bin/node`, or the `node` the install script found) | `~/Library/Logs/cli-openai-bridge.log` |
| `local.subscription-model-gateway.agentgateway` | `agentgateway/scripts/run-agentgateway.sh` | `~/Library/Logs/agentgateway-cli.log` |

The bridge agent sets `GEMINI_WEB_BIN` to `gemini-web/gemini-web.sh` and `GROK_WEB_BIN` to `grok-web/grok-web.sh` in this repository, and `BRIDGE_CAPS` to `gemini-carbon=10/5h,gemini-neon=30/5h,gemini-hydrogen=100/5h`. Once a Gemini model has used its allowance for the 5 hour window the bridge answers 429 without calling the CLI, and agentgateway fails over to the next target. To change the caps, edit `launchd/local.subscription-model-gateway.bridge.plist.template` and run `scripts/install-macos.sh` again.

`agentgateway/scripts/run-agentgateway.sh` sets `umask 077`, reads `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` and optionally `OPENROUTER_API_KEY` from `~/.config/agentgateway/env` if it exists (the file is parsed, never executed, and must be a regular file that only you can access), creates `~/.config/agentgateway` so SQLite can create `data.db`, then picks a config from its parent directory: `agentgateway.yaml` when `OPENROUTER_API_KEY` is set, otherwise `agentgateway.no-openrouter.yaml`, in which case no placeholder key is exported and no request can reach OpenRouter. It replaces `__HOME__` and `__REPO_DIR__` in that config with your home directory and the checkout root, writes the result to `~/.config/agentgateway/run/agentgateway.runtime.yaml` (mode 0600, in a 0700 directory) and runs `~/.agentgateway/bin/agentgateway -f` with that runtime file. Set `AGENTGATEWAY_BIN` to use a different binary and `AGENTGATEWAY_CONFIG` to use a different source config in both cases; it is rendered the same way, and a file without placeholders comes out unchanged. `run-agentgateway.sh --render-only <file>` writes the rendered config to `<file>` and exits without starting anything.

Install or refresh both agents with `scripts/install-macos.sh` from the repository root (see the top-level README).

To stop one, use `launchctl bootout gui/$(id -u)/<label>`.

## Tests

```sh
npm test           # node --test
```

The tests use `node:test` and `node:assert`. They never call the real CLIs: the `*_BIN` variables point at `fixtures/fake-cli.js` (`GROK_WEB_BIN` at `fixtures/fake-grok-web.js`, the same stand-in in its `grok-web` role), which reports how it was invoked and can simulate failures, and a few tests inject a fake runner through `createApp({ run })`. `test/run-agentgateway.test.js` runs the agentgateway run script and the `gemini-web` and `grok-web` launchers against stand-in binaries with a scratch `HOME`, and checks that the two gateway configs and the cost overlay stay consistent. `test/profiles.test.js` covers Claude profiles and the usage gate: the fake `claude` also speaks the `get_usage` control protocol and the stream-json output, steered by JSON files in each test profile's config directory. Servers started by the tests use ephemeral ports (`BRIDGE_PORT=0`), so the suite passes while the real bridge is listening on 18780.
