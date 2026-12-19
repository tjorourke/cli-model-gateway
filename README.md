# subscription-model-gateway

**Why.** Most people who pay for several flat-rate AI subscriptions (Google Workspace Gemini, Claude Max or Claude Teams, ChatGPT Plus or Codex, Grok) still pay per token through API keys for their scripts, bots and tools. Meanwhile the monthly subscription allowances go unused, or get used unevenly across accounts.

**What.** subscription-model-gateway is a local model gateway for macOS. It turns the subscription CLIs (`gemini-web`, `claude`, `codex`, `grok-web`) and several isolated accounts into one standard OpenAI-compatible API behind agentgateway (Solo Enterprise or open source). Requests fail over in the order you choose, secondary accounts are capped before they reach overage, and traffic only spills over to pay-per-token APIs such as OpenRouter once the subscriptions are exhausted or unavailable.

The gateway in front of `cli-openai-bridge` can be either Solo Enterprise for agentgateway or open-source agentgateway. This repository is set up for Solo Enterprise for agentgateway: `agentgateway/agentgateway.yaml` targets v2026.12.2 and uses the Enterprise UI, the SQLite database behind the Analytics and Logs pages, and the virtual-model failover configuration. Open-source agentgateway can point at the same `cli-openai-bridge` OpenAI endpoints (`http://127.0.0.1:18780/gemini/v1`, `/claude/primary/v1`, `/claude/secondary/v1`, `/codex/v1` and `/grok/v1`, plus `/claude/v1` for the first Claude profile), but it needs its own configuration written in the open-source config syntax. No open-source config is included, and the included `agentgateway.yaml` has not been tested on it.

## Architecture

![Architecture overview](docs/architecture.svg)

A request passes through up to three layers, and each boundary between them has one job:

- **Loopback isolation.** The gateway (proxy `127.0.0.1:18790`, UI `127.0.0.1:18791`, admin `127.0.0.1:15000`, stats `127.0.0.1:15020`) and the bridge (`127.0.0.1:18780`) bind to loopback only, because neither has authentication of its own. Clients on the Mac call `127.0.0.1` directly. Remote clients come in through Tailscale serve, which offers HTTPS on `<tailscale-host>` ports 8448 (proxy) and 8449 (UI) and forwards to loopback, so the tailnet's access controls decide who can reach the models.
- **Virtual model aliases.** Clients ask agentgateway for `high`, `medium`, `low`, `grok` or `image`, never for a concrete model. agentgateway maps an alias to an ordered list of targets and retries on 429 and 5xx, so the failover order can change in `agentgateway.yaml` without any client changing. The CLI targets are reached through the bridge. OpenRouter is called by agentgateway directly.
- **One CLI run per request.** `cli-openai-bridge` turns each chat completion into one run of `gemini-web`, `claude`, `codex` or `grok-web`, with a route and a queue per backend, and reports every failure as an HTTP status that agentgateway can act on.
- **Fail-closed usage gating.** A Claude profile with a usage cap is checked through the CLI's `get_usage` request, which uses no tokens. At the cap, on overage, or without a fresh reading the bridge answers 503 at once, so the request moves to the next target and the account is not run past its limit.
- **Timeout hierarchy.** Each layer gives up before the one outside it: 100 seconds for the web CLIs, 120 seconds in the bridge, 150 seconds per attempt in agentgateway and 600 seconds for the whole request. A hung CLI therefore costs one attempt, not the whole request.
- **Zero-cost catalog.** `costs-local-zero.json` overlays the built-in cost catalog and prices the CLI-backed models at 0, because they run on subscriptions.

| Directory | Contents |
| --- | --- |
| `cli-openai-bridge/` | Node.js bridge that runs each chat completion through a local CLI. No npm dependencies. |
| `gemini-web/` | `gemini-web` CLI, which drives gemini.google.com with Playwright and a local browser profile. |
| `grok-web/` | `grok-web` CLI, which drives grok.com the same way. |
| `agentgateway/` | `agentgateway.yaml`, the sample `agentgateway.example.yaml` and `scripts/run-agentgateway.sh`. |
| `launchd/` | LaunchAgent templates for the bridge and for agentgateway. |
| `scripts/` | `install-macos.sh`, which renders, installs and restarts the LaunchAgents, and `smoke-test.sh`. |
| `env.example`, `claude-profiles.example.json` | Samples for the two files that live in `~/.config/agentgateway`. |

The checkout can live in any directory. The LaunchAgents, the run script and the `gemini-web` and `grok-web` launchers all run the code in the checkout that `scripts/install-macos.sh` was run from.

Everything listens on loopback only. Remote access goes through Tailscale (see below).

### Request and failover flow

![Request and failover sequence](docs/request-sequence.svg)

The diagram follows one `POST /v1/chat/completions` with `"model": "high"` on a bad day:

1. agentgateway sends the request to the bridge for `gemini-carbon` (priority 0). The CLI fails or times out, the bridge answers 503, and agentgateway evicts the target for 600 seconds and retries.
2. `claude-primary-opus` (priority 1) is rate limited or fails. It is evicted in the same way.
3. `claude-secondary-opus` (priority 2) is at its usage cap, so the gate is closed. The bridge answers 503 at once without starting the CLI, and the target is evicted.
4. `codex-astra` (priority 3) answers. agentgateway records the request and its cost in SQLite (0 for a subscription CLI) and returns 200 to the client.

Had Codex failed as well, the request would have gone to OpenRouter (priority 4, called directly, not through the bridge) and then to `grok-web` (priority 5). If grok.com needs a new login, `grok-web` exits with code 41, records it in `auth-state.json`, and the bridge answers 503 `grok_relogin_required`.

## Solo Enterprise for agentgateway

`agentgateway/agentgateway.yaml` targets standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2.

- Gateway `cli` on `127.0.0.1:18790` serves the OpenAI paths, such as `POST /v1/chat/completions`.
- Gateway `ui` on `127.0.0.1:18791` serves the enterprise UI.
- A SQLite database at `~/.config/agentgateway/data.db` backs the UI's Analytics and Logs pages.
- Admin and stats listeners are on `127.0.0.1:15000` and `127.0.0.1:15020`.

Clients request an alias, not a concrete model:

| Alias | Tried in order |
| --- | --- |
| `high` | `gemini-carbon`, `claude-primary-opus`, `claude-secondary-opus`, `codex-astra`, OpenRouter `anthropic/claude-opus-5.5`, `grok-web-expert` |
| `medium` | `gemini-neon`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5`, `grok-web-expert` |
| `low` | `gemini-hydrogen`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, OpenRouter `anthropic/claude-sonnet-5.5`, `grok-web-expert` |
| `image` | OpenRouter `google/gemini-nano-banana-3` (direct) |
| `grok` | `grok-web-expert`, OpenRouter `x-ai/grok-4.7` |

`high`, `medium`, `low` and `grok` are virtual models with failover. The order in every tier is Gemini, the primary Claude account, the secondary Claude account, Codex, OpenRouter, then grok.com through `grok-web` as the last resort. One 429 or 5xx evicts a target for 600 seconds, the same as the request timeout, so a target that has failed is not tried again by the same request. The retry policy (11 retries after the first attempt) moves the request to the next target, so a single request can cascade through all six, even if each takes two attempts before it is evicted. In the slowest case, where five targets each run into the 120 second bridge timeout, nothing is left of the 600 second request timeout for the last; a Claude profile that is not configured or closed by its usage gate answers 503 at once and costs no time.

The explicit `grok` alias asks for Grok itself: it goes to grok.com through `grok-web` (model `grok-web-expert`, the Expert mode of the model picker) and falls back to OpenRouter `x-ai/grok-4.7`, which is the internal model `or-grok` (a model and a virtual model cannot share a name). `grok-web-fast` (Fast mode) exists as an internal model and on the bridge, but no alias uses it.

Without an `OPENROUTER_API_KEY` the gateway runs `agentgateway/agentgateway.no-openrouter.yaml`, which is generated from `agentgateway.yaml` without the OpenRouter models and targets: the tiers then end `codex-astra`, `grok-web-expert`, `grok` routes to `grok-web-expert` only, `image` does not exist, and nothing is ever sent to OpenRouter. After editing `agentgateway.yaml`, regenerate it with `node agentgateway/scripts/generate-no-openrouter.mjs` (a test fails when the two are out of sync).

Both configs load `agentgateway/costs-local-zero.json` through `config.modelCatalog`. It is an overlay on the built-in cost catalog that sets the input and output rates of the CLI-backed models (provider `custom`, including the four Claude profile models) to 0, because they run on subscriptions. OpenRouter models keep their built-in prices.

Timeouts form a hierarchy, so that a hung CLI fails over instead of using up the whole request:

| Setting | Value | Bounds |
| --- | --- | --- |
| `--timeout` passed to `gemini-web` and `grok-web` | 100 seconds | waiting for the reply, so the CLI reports its own timeout before the bridge has to stop it |
| `BRIDGE_TIMEOUT_MS` (bridge) | 120 seconds | one request in the bridge, including time spent in its queue, after which the bridge stops the CLI and answers 503 |
| `llm.policies.timeout.backendRequestTimeout` | 150 seconds | one attempt against one target |
| `llm.policies.timeout.requestTimeout` | 600 seconds | the whole request, across all retries |

## Claude accounts (profiles)

The bridge can run Claude under more than one account. Each account is a profile with its own Claude config directory, listed in `~/.config/agentgateway/claude-profiles.json` (or `CLAUDE_PROFILES_FILE`); `claude-profiles.example.json` is a starting point, and `claude-profiles.json` is git-ignored:

```sh
cp claude-profiles.example.json ~/.config/agentgateway/claude-profiles.json
CLAUDE_CONFIG_DIR=~/.claude-secondary claude    # sign in to the second account once
```

The gateway tiers try `/claude/primary` and then `/claude/secondary`. Without a profiles file there is a single profile, `primary`, using the normal `~/.claude` login exactly as before, and `/claude/secondary` answers 503 `claude_profile_not_configured`, so the tiers skip it. A profile with `maxUsagePct` has a usage gate: the bridge reads the account's five-hour and seven-day utilization through the CLI's `get_usage` control request, which makes no model call, and closes the profile (503) once either reaches the cap, when a live request reports overage use (`blockOverage`), or whenever no fresh, valid reading is available. It fails closed: an unreadable reading or an invalid profiles file closes the route, so traffic fails over instead of running up the account. `GET http://127.0.0.1:18780/claude/profiles/status` shows each profile's state. See `cli-openai-bridge/README.md` for the file format and the exact rules.

## grok-web

`grok-web` drives grok.com with a browser profile that you sign in to once (`grok-web login`). The bridge serves it on `/grok/v1/chat/completions` as `grok-web-expert` and `grok-web-fast`, one request at a time, and always passes `--model`, because the model chosen in the picker persists in the profile between prompts.

When grok.com is signed out, has no profile yet, or shows a Cloudflare check, `grok-web` exits with code 41 (with `--json`: `{"ok":false,"error":"relogin_required","reason":"..."}`). The bridge turns that into HTTP 503 with the error code `grok_relogin_required`, so agentgateway marks the target unhealthy and fails over: the tiers simply stop there, and `grok` goes to OpenRouter. A `grok-web` timeout (exit code 4) is 503 `cli_timeout`, as for `gemini-web`. Nothing recovers by itself: someone has to run `grok-web login` on the machine.

For an alerter, `grok-web` keeps `~/.grok-web-cli/auth-state.json` (mode 0600, written atomically). While a new login is needed it holds:

```json
{"status":"relogin_required","reason":"cloudflare_challenge","since":"2026-12-19T10:00:00.000Z","notified":false}
```

`reason` is `signed_out`, `cloudflare_challenge` or `no_profile`. An alerter reads the file, and if `status` is `relogin_required` and `notified` is `false`, sends one alert and sets `notified` to `true`; later failures keep `since` and `notified`. After the next successful reply or login the file is reset to `{"status":"ok","lastOk":"..."}`. Timeouts and other errors do not change it. See `grok-web/README.md` for the details.

## Setup on macOS

Requirements: Node.js 20 or later (`/opt/homebrew/bin/node`, or failing that the first `node` on your `PATH`; set `NODE_BIN` to choose another), Google Chrome, and the `claude` and `codex` CLIs signed in.

1. Install `gemini-web` and sign in once. The launcher is linked, not copied, so it always runs the code in this repository:

   ```sh
   cd gemini-web && npm ci --omit=dev
   mkdir -p ~/.local/bin && ln -sf "$PWD/gemini-web.sh" ~/.local/bin/gemini-web
   gemini-web login
   ```

   The same for `grok-web`:

   ```sh
   cd grok-web && npm ci --omit=dev
   ln -sf "$PWD/grok-web.sh" ~/.local/bin/grok-web
   grok-web login
   ```

2. Install the Solo Enterprise for agentgateway binary to `~/.agentgateway/bin/agentgateway`, following the `setup/install/binary` page of the docs.

3. Create the env file (next section).

4. Install the LaunchAgents:

   ```sh
   scripts/install-macos.sh
   ```

`scripts/install-macos.sh` can be run again at any time, for example after pulling changes. It checks Node.js and the agentgateway binary, runs `npm ci --omit=dev` in `gemini-web` and `grok-web` where `node_modules` is missing, renders both plist templates for your home directory and this checkout, lints the results with `plutil -lint`, writes them to `~/Library/LaunchAgents/<label>.plist`, restarts both agents, stops the `gemini-web` and `grok-web` daemons so that they reload their code, and sets `~/.gemini-web-cli` and `~/.grok-web-cli` to mode 0700 with 0600 files (inside `~/.grok-web-cli/profile`, the browser profile, only the directory itself is touched). It does not read or print secrets.

Nothing in the repository holds an absolute path. The files in `launchd/` are templates with the placeholders `__HOME__`, `__REPO_DIR__`, `__NODE_BIN__` and `__NODE_DIR__`, which the install script replaces (escaped for XML) with your home directory, the checkout root and the Node.js path it found. If you move the checkout, run the script again. `scripts/install-macos.sh --render-only <dir>` only writes the rendered plists to `<dir>` and lints them, without installing anything.

The agentgateway configs use `__HOME__` and `__REPO_DIR__` in the same way. On every start `run-agentgateway.sh` takes the `agentgateway.yaml` (or `agentgateway.no-openrouter.yaml`) in its parent directory, replaces the placeholders, writes the result to `~/.config/agentgateway/run/agentgateway.runtime.yaml` (mode 0600, in a 0700 directory) and starts agentgateway with that file. Set `AGENTGATEWAY_CONFIG` to use a different source config, which is rendered the same way, or `AGENTGATEWAY_BIN` to use a different binary. `gemini-web.sh` and `grok-web.sh` run the `bin/gemini-web.js` and `bin/grok-web.js` beside them.

If you installed an earlier version of this repository, its two agents had personal labels of the form `com.<name>.cli-openai-bridge` and `com.<name>.agentgateway-cli`. The install script boots those out and removes their plists from `~/Library/LaunchAgents`, so that the old and new agents do not both bind the same ports.

## Env file

Secrets live outside the repository in `~/.config/agentgateway/env`. `env.example` is a starting point:

```sh
(
  umask 077
  mkdir -p ~/.config/agentgateway
  cp env.example ~/.config/agentgateway/env
)
```

Then edit the copy: set `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY`, and either set `OPENROUTER_API_KEY` or delete that line.

`run-agentgateway.sh` reads this file as data and never executes it. Only `KEY=VALUE` lines for `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` and `OPENROUTER_API_KEY` are used; the value may be wrapped in single or double quotes, comments and blank lines are skipped, and every other line is ignored. Nothing from the file is printed. The script refuses to start, naming the file, if it is a symbolic link, is not owned by you, or can be accessed by group or others (`chmod 600` fixes the last). It also sets `umask 077`, so the SQLite database is created private.

`ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` is required. `OPENROUTER_API_KEY` is optional: without it `run-agentgateway.sh` starts the gateway with `agentgateway.no-openrouter.yaml` (unless `AGENTGATEWAY_CONFIG` is set), exports no placeholder key, and the CLI-backed models work as normal. Never put either key in `agentgateway.yaml` or commit them. The `.gitignore` excludes env files, keys and databases.

## launchd

| Agent | Runs | Log |
| --- | --- | --- |
| `local.subscription-model-gateway.bridge` | the bridge on `127.0.0.1:18780` | `~/Library/Logs/cli-openai-bridge.log` |
| `local.subscription-model-gateway.agentgateway` | `run-agentgateway.sh` | `~/Library/Logs/agentgateway-cli.log` |

Both start at login and are restarted if they exit. The repository holds them as `launchd/<label>.plist.template`, and `scripts/install-macos.sh` renders, installs and restarts them. The bridge agent runs `cli-openai-bridge/src/server.js` from this repository with `GEMINI_WEB_BIN` set to `gemini-web/gemini-web.sh` and `GROK_WEB_BIN` set to `grok-web/grok-web.sh`, so neither depends on what `~/.local/bin` links to.

To stop one: `launchctl bootout gui/$(id -u)/<label>`.

## Customising your config

The samples are `agentgateway/agentgateway.example.yaml` (a commented copy of the gateway config), `env.example` (the env file) and `claude-profiles.example.json` (the Claude accounts). The live gateway config is `agentgateway/agentgateway.yaml`. Common changes:

- **Drop a backend you do not use.** Remove its entries from `llm.models` and every failover target that names them under `llm.virtualModels`. Each virtual model must keep at least one target.
- **Reorder failover.** Change the `priority` numbers of the targets in `virtualModels`. Lower numbers are tried first.
- **Change a Claude account's cap.** Edit `maxUsagePct` for the profile in `~/.config/agentgateway/claude-profiles.json`. `claude-profiles.example.json` shows the format and `cli-openai-bridge/README.md` has the exact rules.
- **Change the timeouts.** There are four, and each must stay longer than the one before it: the `--timeout` passed to the web CLIs (100 seconds), `BRIDGE_TIMEOUT_MS` in the bridge (120 seconds), `backendRequestTimeout` (150 seconds) and `requestTimeout` (600 seconds). The last two are in `agentgateway.yaml` under `llm.policies.timeout`. Keep `health.eviction.duration` equal to `requestTimeout`.

After editing `agentgateway.yaml`:

1. Regenerate the variant without OpenRouter:

   ```sh
   node agentgateway/scripts/generate-no-openrouter.mjs
   ```

2. Render the placeholders into a scratch file. This picks the same config that the gateway would start with and does not touch the running gateway:

   ```sh
   agentgateway/scripts/run-agentgateway.sh --render-only /tmp/agentgateway.check.yaml
   ```

3. Validate the rendered file with the agentgateway `--validate-only` option. A file that still contains `__HOME__` or `__REPO_DIR__` is not a usable config, so validate the rendered file, not the one in the repository.

4. Restart:

   ```sh
   scripts/install-macos.sh
   ```

The gateway runs from the rendered copy in `~/.config/agentgateway/run`, so an edit to `agentgateway.yaml` takes effect only after a restart.

## Tailscale serve

Expose the proxy and the UI to your tailnet over HTTPS, without opening either to the public internet:

```sh
tailscale serve --bg --https=8448 http://127.0.0.1:18790   # proxy
tailscale serve --bg --https=8449 http://127.0.0.1:18791   # UI
tailscale serve status
```

Clients on the tailnet then use `https://<machine>.<tailnet>.ts.net:8448/v1` as the OpenAI base URL, and the UI is at `https://<machine>.<tailnet>.ts.net:8449/`.

Note: neither the proxy nor the UI has any authentication of its own. Once served this way, every device and user that your tailnet access controls allow to reach these ports can use the models and change the gateway through the UI. Access control is entirely the tailnet's, so restrict both ports with Tailscale grants or ACLs.

## Running tests

```sh
(cd cli-openai-bridge && npm test)           # no dependencies needed
(cd gemini-web && npm ci && npm test)
(cd grok-web && npm test)
```

No test suite calls the real CLIs or a real browser session, and none needs port 18780 to be free.

## Smoke test

`scripts/smoke-test.sh` checks the running stack end to end and prints one `PASS` or `FAIL` line per check: each backend through the bridge (`gemini-carbon`, `gemini-neon`, `gemini-hydrogen`, `claude-opus`, `claude-sonnet`, `codex-astra`, `grok-web-expert`, `grok-web-fast`), `claude-opus` and `claude-sonnet` on the `primary` and `secondary` Claude profiles (a profile that is not configured or is closed by its usage gate is reported as `SKIP`), the profile status endpoint, the tiers `high`, `medium` and `low` and the `grok` alias through the gateway (for `grok` it reports which backend model answered), streaming on `low`, the UI and the model list. For the gateway and the UI it tries Tailscale first: `SMOKE_TAILSCALE_GATEWAY_URL` and `SMOKE_TAILSCALE_UI_URL` if set, otherwise `https://<this machine's tailnet name>:8448` and `:8449`, taken from `tailscale status --json` when the `tailscale` CLI is installed. Without a Tailscale URL, or when it cannot be reached, it uses `127.0.0.1:18790` and `127.0.0.1:18791`. `GATEWAY_URL` and `UI_URL` override all of this. It exits non-zero if any check fails. It sends real prompts, so it uses a little subscription quota.
