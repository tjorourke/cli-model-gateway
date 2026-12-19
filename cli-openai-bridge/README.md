# cli-openai-bridge

A small OpenAI-compatible HTTP bridge. Each chat completion request is run through a local CLI (`gemini-web`, `claude` or `codex`) and the reply is returned as OpenAI-format JSON. It uses only the Node.js standard library (Node 20 or later, no npm dependencies).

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

`<provider>` is `gemini`, `claude` or `codex`.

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
| `codex-astra` | `codex exec --skip-git-repo-check --ephemeral -s read-only -m gpt-6.3-astra -o <tmpfile> -` |

Tier aliases: `high`, `medium` and `low`.

| Path | `high` | `medium` | `low` | model missing or `*` |
| --- | --- | --- | --- | --- |
| `/v1/...` | `gemini-carbon` | `gemini-neon` | `gemini-hydrogen` | 400 (missing), 404 (`*`) |
| `/gemini/v1/...` | `gemini-carbon` | `gemini-neon` | `gemini-hydrogen` | `gemini-neon` |
| `/claude/v1/...` | `claude-opus` | `claude-sonnet` | `claude-sonnet` | `claude-sonnet` |
| `/codex/v1/...` | `codex-astra` | `codex-astra` | `codex-astra` | `codex-astra` |

Using a provider path with a model of a different provider returns 400. The tier tables live in `src/models.js`.

## How a request is run

- The messages are flattened into one plain-text prompt: system and developer messages first, then every other message in order, each labelled by role (`System:`, `User:`, `Assistant:`) and separated by blank lines. Only text parts of array content are used.
- The prompt is written to the CLI's stdin. The CLI is started with `child_process.spawn` without a shell, in an empty temporary directory that is removed afterwards.
- `gemini-web` calls are serialised (one browser profile). `claude` and `codex` calls share a concurrency limit.
- Token usage is taken from the CLI output when present (claude), otherwise it is reported as zeros.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `BRIDGE_PORT` | `18780` | Listening port |
| `BRIDGE_HOST` | `127.0.0.1` | Listening host. Non-loopback hosts are refused unless `BRIDGE_ALLOW_NONLOOPBACK=1` |
| `BRIDGE_ALLOW_NONLOOPBACK` | unset | Set to `1` to allow a non-loopback `BRIDGE_HOST` |
| `BRIDGE_TIMEOUT_MS` | `300000` | Per-request CLI timeout. The child is killed and 503 is returned |
| `BRIDGE_MAX_CONCURRENT` | `4` | Maximum concurrent `claude` and `codex` runs |
| `BRIDGE_CAPS` | unset (off) | Local caps, for example `gemini-carbon=10/5h,gemini-neon=30/5h,gemini-hydrogen=100/5h`. Units: `s`, `m`, `h`, `d` |
| `GEMINI_WEB_BIN` | `gemini-web` | Binary name or path, resolved via `PATH` |
| `CLAUDE_BIN` | `claude` | Binary name or path |
| `CODEX_BIN` | `codex` | Binary name or path |

Caps are a sliding window per model, held in memory only. When a cap is exceeded the bridge returns 429 without calling the CLI.

## Errors

Errors use the OpenAI shape `{"error":{"message":"...","type":"...","code":"..."}}`.

| Status | When |
| --- | --- |
| 400 | Invalid JSON, missing or empty `messages`, missing `model` on `/v1/...`, model belongs to another provider |
| 404 | Unknown path, or unknown model (`code: "model_not_found"`) |
| 405 | Wrong method on a known path |
| 429 | The CLI reported a rate limit, quota or usage limit, or a local cap was exceeded |
| 503 | Not signed in, binary missing, timeout, browser launch failure or any other CLI failure |

`gemini-web` exit codes 3 (not signed in) and 4 (timed out) give 503 unless the output shows a rate limit, in which case 429 wins.

CLI output is used only to classify a failure. It is never echoed in a response or written to the log. The log is one line per request: time, method, path, model, status and duration.

## agentgateway config and tier aliases

`agentgateway.yaml` is a config for standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2 that sits in front of the bridge. It defines two loopback gateways:

| Gateway | Address | Purpose |
| --- | --- | --- |
| `cli` | `127.0.0.1:18790` | LLM proxy, serves the usual OpenAI paths such as `POST /v1/chat/completions` |
| `ui` | `127.0.0.1:18791` | Dedicated gateway for the enterprise UI |

The UI's Analytics and Logs pages are backed by a SQLite database at `~/.config/agentgateway/data.db` (`config.database.url`). The licence key is read from `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` in the environment and is never stored in the config file.

Clients ask for a tier instead of a bridge model:

| Alias | Tried in order |
| --- | --- |
| `high` | `gemini-carbon`, `claude-opus`, `codex-astra`, OpenRouter `anthropic/claude-opus-5.5` |
| `medium` | `gemini-neon`, `claude-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5` |
| `low` | `gemini-hydrogen`, `claude-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5` |

Each alias is a virtual model with failover routing. A single 429 or 5xx from a target evicts it for 30 seconds (`consecutiveFailures: 1`), and the retry policy (7 attempts on 429, 500, 502, 503 and 504) sends the same request to the next target, so one cold request can cascade through all four even if a target takes two attempts before it is evicted. Request and backend timeouts are 300 seconds, matching `BRIDGE_TIMEOUT_MS`. The admin and stats listeners are bound to `127.0.0.1:15000` and `127.0.0.1:15020`.

Two more models can be requested directly and go straight to OpenRouter: `image` (`google/gemini-nano-banana-3`) and `grok` (`x-ai/grok-4.7`). The bridge models themselves are internal, so they are reachable only through the aliases.

The OpenRouter models read `OPENROUTER_API_KEY` from the environment of the agentgateway process. The bridge needs no key. Rate limits are not set in this file.

```sh
~/.agentgateway/bin/agentgateway -f agentgateway.yaml
```

## Running under launchd

`launchd/` holds two macOS LaunchAgents that start at login and are restarted if they exit (`RunAtLoad` and `KeepAlive`). The paths in them are absolute and assume this checkout lives at `/Users/tomorourke/code/cli-openai-bridge`.

| Agent | Runs | Log |
| --- | --- | --- |
| `com.tomorourke.cli-openai-bridge` | `/opt/homebrew/bin/node src/server.js` on `127.0.0.1:18780` | `~/Library/Logs/cli-openai-bridge.log` |
| `com.tomorourke.agentgateway-cli` | `scripts/run-agentgateway.sh` | `~/Library/Logs/agentgateway-cli.log` |

The bridge agent sets `BRIDGE_CAPS` to `gemini-carbon=10/5h,gemini-neon=30/5h,gemini-hydrogen=100/5h`. Once a Gemini model has used its allowance for the 5 hour window the bridge answers 429 without calling the CLI, and agentgateway fails over to the next target. Edit the plist and reload the agent to change the caps.

`scripts/run-agentgateway.sh` sources `~/.config/agentgateway/env` if it exists (put `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=...` there, and optionally `OPENROUTER_API_KEY=...`), falls back to a placeholder OpenRouter key so agentgateway still starts without one, creates `~/.config/agentgateway` so SQLite can create `data.db`, then runs `~/.agentgateway/bin/agentgateway -f agentgateway.yaml`. Set `AGENTGATEWAY_BIN` to use a different binary and `AGENTGATEWAY_CONFIG` to use a different config file. Keep the env file private (`chmod 600`). With the placeholder key the OpenRouter targets fail, and the bridge models work as normal.

```sh
cp launchd/*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomorourke.cli-openai-bridge.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomorourke.agentgateway-cli.plist
```

To stop one, use `launchctl bootout gui/$(id -u)/<label>`.

## Tests

```sh
npm test           # node --test
```

The tests use `node:test` and `node:assert`. They never call the real CLIs: the three `*_BIN` variables point at `fixtures/fake-cli.js`, a stand-in that reports how it was invoked and can simulate failures, and a few tests inject a fake runner through `createApp({ run })`.
