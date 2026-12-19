# cli-model-gateway

A local model gateway for macOS. Subscription CLIs (`gemini-web`, `claude`, `codex`) are exposed as an OpenAI-compatible API, with Solo Enterprise for agentgateway in front to provide tier aliases, failover and a UI.

## Architecture

```
client
  |  OpenAI API, model: high | medium | low | image | grok
  v
Solo Enterprise for agentgateway   127.0.0.1:18790 (proxy), 127.0.0.1:18791 (UI)
  |                                        \
  v                                         v
cli-openai-bridge  127.0.0.1:18780       OpenRouter (overflow, image, grok)
  |
  v
gemini-web | claude | codex   (local CLIs, one run per request)
```

| Directory | Contents |
| --- | --- |
| `cli-openai-bridge/` | Node.js bridge that runs each chat completion through a local CLI. No npm dependencies. |
| `gemini-web/` | `gemini-web` CLI, which drives gemini.google.com with Playwright and a local browser profile. |
| `agentgateway/` | `agentgateway.yaml` and `scripts/run-agentgateway.sh`. |
| `launchd/` | LaunchAgents for the bridge and for agentgateway. |

Everything listens on loopback only. Remote access goes through Tailscale (see below).

## Solo Enterprise for agentgateway

`agentgateway/agentgateway.yaml` targets standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2.

- Gateway `cli` on `127.0.0.1:18790` serves the OpenAI paths, such as `POST /v1/chat/completions`.
- Gateway `ui` on `127.0.0.1:18791` serves the enterprise UI.
- A SQLite database at `~/.config/agentgateway/data.db` backs the UI's Analytics and Logs pages.
- Admin and stats listeners are on `127.0.0.1:15000` and `127.0.0.1:15020`.

Clients request an alias, not a concrete model:

| Alias | Tried in order |
| --- | --- |
| `high` | `gemini-carbon`, `claude-opus`, `codex-astra`, OpenRouter `anthropic/claude-opus-5.5` |
| `medium` | `gemini-neon`, `claude-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5` |
| `low` | `gemini-hydrogen`, `claude-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5` |
| `image` | OpenRouter `google/gemini-nano-banana-3` (direct) |
| `grok` | OpenRouter `x-ai/grok-4.7` (direct) |

`high`, `medium` and `low` are virtual models with failover. One 429 or 5xx evicts a target for 30 seconds, and the retry policy (7 attempts) moves the same request to the next target, so a single request can cascade through all four. Timeouts are 300 seconds.

## Setup on macOS

Requirements: Node.js 20 or later (the LaunchAgent expects `/opt/homebrew/bin/node`), Google Chrome, and the `claude` and `codex` CLIs signed in.

1. Install `gemini-web` and sign in once:

   ```sh
   cd gemini-web && npm install
   mkdir -p ~/.local/bin && cp gemini-web.sh ~/.local/bin/gemini-web && chmod +x ~/.local/bin/gemini-web
   gemini-web login
   ```

2. Install the Solo Enterprise for agentgateway binary to `~/.agentgateway/bin/agentgateway`, following the `setup/install/binary` page of the docs.

3. Create the env file (next section).

4. Install the LaunchAgents (see launchd).

Note: the launcher `gemini-web.sh`, the run script and the plists contain absolute paths to the original checkouts (`~/code/gemini-web-cli` and `~/code/cli-openai-bridge`). Adjust them if you run from this repository instead, or set `AGENTGATEWAY_CONFIG` and `AGENTGATEWAY_BIN` for the run script.

## Env file

Secrets live outside the repository in `~/.config/agentgateway/env`, which `run-agentgateway.sh` sources without printing anything:

```sh
mkdir -p ~/.config/agentgateway
cat > ~/.config/agentgateway/env <<'ENV'
ENTERPRISE_AGENTGATEWAY_LICENSE_KEY=<your licence key>
OPENROUTER_API_KEY=<optional>
ENV
chmod 600 ~/.config/agentgateway/env
```

`ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` is required. `OPENROUTER_API_KEY` is optional: without it a placeholder is used, the OpenRouter targets fail and the CLI-backed models work as normal. Never put either key in `agentgateway.yaml` or commit them. The `.gitignore` excludes env files, keys and databases.

## launchd

| Agent | Runs | Log |
| --- | --- | --- |
| `com.tomorourke.cli-openai-bridge` | the bridge on `127.0.0.1:18780` | `~/Library/Logs/cli-openai-bridge.log` |
| `com.tomorourke.agentgateway-cli` | `run-agentgateway.sh` | `~/Library/Logs/agentgateway-cli.log` |

Both start at login and are restarted if they exit.

```sh
plutil -lint launchd/*.plist
cp launchd/*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomorourke.cli-openai-bridge.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomorourke.agentgateway-cli.plist
```

To stop one: `launchctl bootout gui/$(id -u)/<label>`.

## Tailscale serve

Expose the proxy and the UI to your tailnet over HTTPS, without opening either to the public internet:

```sh
tailscale serve --bg --https=8448 http://127.0.0.1:18790   # proxy
tailscale serve --bg --https=8449 http://127.0.0.1:18791   # UI
tailscale serve status
```

Clients on the tailnet then use `https://<machine>.<tailnet>.ts.net:8448/v1` as the OpenAI base URL, and the UI is at `https://<machine>.<tailnet>.ts.net:8449/`.

## Running tests

```sh
cd cli-openai-bridge && npm test                 # no dependencies needed
cd gemini-web && npm install && npm test
```

Neither test suite calls the real CLIs or a real browser session.
