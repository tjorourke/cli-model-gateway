# subscription-model-gateway

My scripts use my Gemini, Claude, Codex and Grok subscriptions through one OpenAI-compatible endpoint on my Mac. The bridge runs the CLIs with their existing logins. I can change which account gets tried first, cap a second account and choose whether to pay per token through Vertex AI or OpenRouter if a CLI fails.

The supplied config is for stock Solo Enterprise for agentgateway, with no custom plugin. I run the gateway in OrbStack, and it can also run directly on macOS. The `auto` and `claude-auto` models use the adaptive routing (`routing.auto`) in Solo Enterprise for agentgateway. Open-source agentgateway can use the same [bridge endpoints](cli-openai-bridge/README.md) with its own config.

The repository also holds [bot-broker](bot-broker/README.md), a job broker that lets bots on separate accounts hand work to each other over REST and MCP. It runs on its own or behind the gateway's [MCP hub](#mcp-gateway).

## What is in this repository

| Path | Contents |
| --- | --- |
| [`bot-broker/`](bot-broker/README.md) | Provider-neutral job broker between bot accounts: REST, MCP, `broker-cli` and `broker-ctl`. Successor to grok-broker. |
| [`grok-broker/`](grok-broker/README.md) | The earlier broker for Grok Bots, kept for existing installs. |
| `agentgateway/` | Gateway configs, `docker-compose.yml` and `scripts/run-agentgateway.sh`. |
| [`cli-openai-bridge/`](cli-openai-bridge/README.md) | Node.js bridge that runs each chat completion through a local CLI. No npm dependencies. |
| [`gemini-web/`](gemini-web/README.md) | `gemini-web` CLI, which drives gemini.google.com with Playwright and a local browser profile. |
| [`grok-web/`](grok-web/README.md) | `grok-web` CLI, which drives grok.com the same way. |
| `scripts/` | `agent-launcher` (a launcher for `claude`, `codex` and `opencode`, with the `agent-loop` symlink), `install-macos.sh`, `deploy-orbstack.sh`, `smoke-test.sh`, `verify-native-cli.py`, `model-router` and `gateway-summarise`. |
| `launchd/` | LaunchAgent templates for the bridge and for agentgateway. The brokers keep their own. |
| `skills/` | Agent skill for setting up the gateway. |
| `docs/` | Setup, native CLI, agent-launcher and Vertex AI guides, and diagrams. |
| `env.example`, `claude-profiles.example.json` | Samples for two files that live in `~/.config/agentgateway`. |

## Documentation

- [Setup guide for macOS](docs/setup.md)
- [bot-broker: jobs between bot accounts, and its MCP tools](bot-broker/README.md)
- [Routing Vertex AI through a corporate gateway](docs/vertex-corporate-gateway.md)
- [Native CLI gateway: claude, opencode and codex through one endpoint](docs/native-cli-gateway.md)
- [agent-launcher: one front door to claude, codex and opencode](docs/agent-launcher.md)
- [Rendered native config example](agentgateway/agentgateway.rendered.example.yaml)
- [Claude profiles example](claude-profiles.example.json)
- [Agent skill for setting up the gateway](skills/setup-subscription-model-gateway/SKILL.md)

## Architecture

![Architecture overview](docs/architecture.svg)

- **On the Mac.** Clients call `http://127.0.0.1:18790/v1`. Compose publishes the proxy, UI, admin and stats ports on loopback only. The bridge listens on `127.0.0.1:18780`.
- **In OrbStack.** Stock Solo Enterprise for agentgateway serves the tiers, with no plugin loaded. For `auto`, adaptive routing picks one of the listed models. For a failover alias, agentgateway tries the targets for the alias in order. It calls the bridge for CLI targets and contacts Vertex AI and OpenRouter directly when configured.
- **One CLI run per bridge attempt.** `cli-openai-bridge` turns each chat completion into one run of `gemini-web`, `claude`, `codex` or `grok-web`, with a route and a queue per backend, and reports every failure as an HTTP status that agentgateway can act on.
- **Fail-closed usage gating.** A Claude profile with a usage cap is checked through the CLI's `get_usage` request, which uses no tokens. At the cap, on overage, or without a fresh reading the bridge answers 503 at once, so the request moves to the next target and the account is not run past its limit.
- **Timeout hierarchy.** The web CLIs time out after 100 seconds and the bridge stops them after 120. The bridge stops `claude` and `codex` after 180 seconds without output (`BRIDGE_IDLE_TIMEOUT_MS`), and every stdout or stderr chunk resets that timer, with a hard cap of 840 seconds (`BRIDGE_MAX_TIMEOUT_MS`). The gateway allows 870 seconds per attempt and 900 seconds for the whole request.
- **Zero-cost catalogue.** `costs-local-zero.json` overlays the built-in cost catalogue and prices the CLI-backed models at 0, because they run on subscriptions.

The checkout can live in any directory. The LaunchAgents, the run script and the `gemini-web` and `grok-web` launchers all run the code in the checkout that `scripts/install-macos.sh` was run from.

For remote access I use [Tailscale Serve](#tailscale-serve). Neither the proxy nor the UI checks who is calling it.

### Request and failover flow

![Request and failover sequence](docs/request-sequence.svg)

The client sends `POST /v1/chat/completions` with `"model": "high"`. agentgateway tries the targets of the `high` tier in priority order.

1. agentgateway sends the request to the bridge for `gemini-carbon` (priority 0). The CLI fails or times out, the bridge answers 503, and agentgateway evicts the target for 900 seconds and retries.
2. `claude-primary-opus` (priority 1) is rate limited or fails. It is evicted in the same way.
3. `claude-secondary-opus` (priority 2) is at its usage cap, so the gate is closed. The bridge answers 503 at once without starting the CLI, and the target is evicted.
4. `codex-astra` (priority 3) answers. agentgateway records the request and its cost in SQLite (0 for a subscription CLI) and returns 200 to the client.

If Codex also fails, the remaining targets are Vertex AI and OpenRouter when configured, then `grok-web`.

## Adaptive routing with auto and claude-auto

`auto` and `claude-auto` are virtual models with `routing.auto`, the adaptive routing in Solo Enterprise for agentgateway. The gateway scores the prompt, picks one of the listed models, and keeps a session on the model it picked. The Routing and Savings pages in the Enterprise UI show what was chosen.

| Model | For | Models, cheapest to most capable |
| --- | --- | --- |
| `auto` | kagent, bots and other clients that do not send Anthropic credentials | `gemini-hydrogen`, `gemini-neon`, `claude-primary-opus` (all through `cli-openai-bridge`) |
| `claude-auto` | Claude Code, over the Anthropic passthrough | `anthropic-oauth-haiku`, `anthropic-oauth-sonnet`, `anthropic-oauth-opus` |

`routing.auto` currently has to target concrete `llm.models` entries. A target that is itself a virtual model, such as a failover tier, fails validation with `virtual model target <name> does not match any llm.models entry`. So `auto` and `claude-auto` choose between single models and do not fail over on their own. Ask for `low`, `medium`, `high` or `oauth-tools-<tier>` when you want failover.

## agent-launcher

`scripts/agent-launcher` runs one prompt through `claude`, `codex` or `opencode` and moves to the next one when a CLI hits a quota or rate limit, has expired auth, is missing, exits non-zero or times out. The `claude` step expands to one step per signed-in Claude profile, most headroom first. `scripts/agent-loop` is a symlink to it, so older commands keep working.

For every claude launch, agent-launcher sets `ANTHROPIC_BASE_URL` to the gateway and removes `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY`, so Claude Code sends its own subscription login through the gateway. It also removes old `oauth-tools-*` model pins. Settings live in `~/.config/agent-launcher/config.env`, falling back to `~/.config/agent-loop/config.env`, and `AGENT_LAUNCHER_*` variables are read before the older `AGENT_LOOP_*` names. See [agent-launcher](docs/agent-launcher.md).

## Solo Enterprise for agentgateway

`agentgateway/agentgateway.yaml` targets standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2.

- Gateway `cli` on `127.0.0.1:18790` serves the OpenAI paths, such as `POST /v1/chat/completions`.
- Gateway `ui` on `127.0.0.1:18791` serves the enterprise UI.
- A SQLite database at `~/.config/agentgateway/data.db` backs the UI's Analytics and Logs pages.
- Admin and stats listeners are on `127.0.0.1:15000` and `127.0.0.1:15020`.

For a failover alias, agentgateway tries the targets in this order.

| Alias | Tried in order |
| --- | --- |
| `super-high` | `claude-primary-fable`, `claude-secondary-fable` (both Claude Opus, `claude-opus-5-6`), `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-opus-5.6` (`or-super-high-fable`), OpenRouter `google/gemini-4-carbon` (`or-super-high-gemini`), `grok-web-expert` |
| `high` | `gemini-carbon`, `claude-primary-opus`, `claude-secondary-opus`, `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-opus-5.6`, `grok-web-expert` |
| `medium` | `gemini-neon`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-sonnet-5` (`vertex-sonnet`, optional), OpenRouter `anthropic/claude-sonnet-5.6`, `grok-web-expert` |
| `low` | `gemini-hydrogen`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-haiku-4-5` (`vertex-haiku`, optional), Vertex `google/gemini-2.5-flash` (`vertex-gemini-flash`, optional), OpenRouter `anthropic/claude-sonnet-5.6`, `grok-web-expert` |
| `image` | OpenRouter `google/gemini-nano-banana-3` (direct) |
| `grok` | `grok-web-expert`, OpenRouter `x-ai/grok-4.7` |
| `auto` | adaptive routing over `gemini-hydrogen`, `gemini-neon`, `claude-primary-opus` |
| `claude-auto` | adaptive routing over `anthropic-oauth-haiku`, `anthropic-oauth-sonnet`, `anthropic-oauth-opus` |
| `oauth-tools-low`, `oauth-tools-medium`, `oauth-tools-high`, `oauth-tools-super-high` | the matching `anthropic-oauth-*` passthrough model, then Vertex AI, then OpenRouter |

Use `super-high` for planning, architecture, debugging and reviews. It tries Claude Opus 5.6 on both accounts before Codex, and does not start with Gemini. The bridge passes the fixed model ID `claude-opus-5-6` to Claude. The `*-fable` names of these targets are historical.

`super-high`, `high`, `medium`, `low` and `grok` are virtual models with failover. The order in `high`, `medium` and `low` is Gemini, the primary Claude account, the secondary Claude account, Codex, Vertex AI (optional), OpenRouter, then grok.com through `grok-web` as the last resort. One 429 or 5xx evicts a target for 900 seconds, the same as the request timeout, so a target that has failed is not tried again by the same request. The retry policy (15 retries after the first attempt, on 429, 500, 502, 503 and 504, with a 1 second pause before each retry) moves the request to the next target, so a single request can cascade through all eight targets of the longest tier (`low`). The pause is there because eviction is applied by a background worker: without it, the retry could reach the same target again before the worker had moved it out. In the slowest case, where three targets each run into the 300 second bridge timeout for `claude` or `codex`, nothing is left of the 900 second request timeout for the later ones. A Claude profile that is not configured or closed by its usage gate answers 503 at once and costs no time.

Vertex AI is an optional pay-per-token step after the flat-rate subscriptions and before OpenRouter. It is switched on by two variables, each on its own: `VERTEX_CLAUDE_PROJECT` (the Google Cloud project for Claude on Vertex: `vertex-opus`, `vertex-sonnet` and `vertex-haiku`) and `VERTEX_GEMINI_PROJECT` (the project for Gemini on Vertex: `vertex-gemini-flash`). `VERTEX_REGION` sets the region for all four and defaults to `global`. When a project variable is unset or empty, `run-agentgateway.sh` leaves the models that need it and their failover targets out of the config it starts the gateway with, so the tiers run exactly as they do without Vertex. agentgateway signs in to Vertex with Google Application Default Credentials (`auth.gcp.type: accessToken`), so run `gcloud auth application-default login` once as the user that the LaunchAgent runs as. No Google key is stored in the config or the env file. When `~/.config/gcloud/application_default_credentials.json` exists and is a readable regular file, `scripts/deploy-orbstack.sh` automatically mounts `~/.config/gcloud` read-only at `/run/gcloud` in OrbStack and sets `GOOGLE_APPLICATION_CREDENTIALS` to `/run/gcloud/application_default_credentials.json`. Otherwise, it skips both steps. Vertex is billed per token at the built-in catalogue prices.

The explicit `grok` alias asks for Grok itself: it goes to grok.com through `grok-web` (model `grok-web-expert`, the Expert mode of the model picker) and falls back to OpenRouter `x-ai/grok-4.7`, which is the internal model `or-grok` (a model and a virtual model cannot share a name). `grok-web-fast` (Fast mode) exists as an internal model and on the bridge, but no alias uses it.

Without an `OPENROUTER_API_KEY` the gateway runs `agentgateway/agentgateway.no-openrouter.yaml`, which is generated from `agentgateway.yaml` without the OpenRouter models and targets: the tiers then end `codex-astra`, `grok-web-expert` (with the Vertex models in between when a Vertex project is set), `grok` routes to `grok-web-expert` only, `image` does not exist, and nothing is ever sent to OpenRouter. After editing `agentgateway.yaml`, regenerate it with `node agentgateway/scripts/generate-no-openrouter.mjs` (a test fails when the two are out of sync).

Both configs load `agentgateway/costs-local-zero.json` through `config.modelCatalog`. It is an overlay on the built-in cost catalogue that sets the input and output rates of the CLI-backed models (provider `custom`, including the six Claude profile models) to 0, because they run on subscriptions. OpenRouter and Vertex models keep their built-in prices.

Timeouts form a hierarchy, so that a hung CLI fails over instead of using up the whole request:

| Setting | Value | Bounds |
| --- | --- | --- |
| `--timeout` passed to `gemini-web` and `grok-web` | 100 seconds | waiting for the reply, so the CLI reports its own timeout before the bridge has to stop it |
| `BRIDGE_TIMEOUT_MS` (bridge) | 120 seconds for `gemini-web` and `grok-web`; 180 seconds idle / 840 seconds hard cap for `claude` and `codex` (`BRIDGE_IDLE_TIMEOUT_MS` / `BRIDGE_MAX_TIMEOUT_MS`) | one request in the bridge, including time spent in its queue, after which the bridge stops the CLI and answers 503. Setting `BRIDGE_TIMEOUT_MS` applies it to every provider |
| `llm.policies.timeout.backendRequestTimeout` | 870 seconds | one attempt against one target |
| `llm.policies.timeout.requestTimeout` | 900 seconds | the whole request, across all retries |

## Claude accounts (profiles)

The bridge can run Claude under more than one account. Each account is a profile with its own Claude config directory, listed in `~/.config/agentgateway/claude-profiles.json` (or `CLAUDE_PROFILES_FILE`). `claude-profiles.example.json` is a starting point, and `claude-profiles.json` is git-ignored:

```sh
cp claude-profiles.example.json ~/.config/agentgateway/claude-profiles.json
CLAUDE_CONFIG_DIR=~/.claude-secondary claude    # sign in to the second account once
```

The gateway tiers try `/claude/primary` and then `/claude/secondary`. Without a profiles file there is a single profile, `primary`, using the normal `~/.claude` login exactly as before, and `/claude/secondary` answers 503 `claude_profile_not_configured`, so the tiers skip it. A profile with `maxUsagePct` has a usage gate: the bridge reads the account's five-hour and seven-day utilisation through the CLI's `get_usage` control request, which makes no model call, and closes the profile (503) once either reaches the cap, when a live request reports overage use (`blockOverage`), or whenever no fresh, valid reading is available. It fails closed: an unreadable reading or an invalid profiles file closes the route, so traffic fails over instead of running up the account. `GET http://127.0.0.1:18780/claude/profiles/status` shows each profile's state. See `cli-openai-bridge/README.md` for the file format and the exact rules.

## grok-web

`grok-web` drives grok.com with a browser profile that you sign in to once (`grok-web login`). The bridge serves it on `/grok/v1/chat/completions` as `grok-web-expert` and `grok-web-fast`, one request at a time, and always passes `--model`, because the model chosen in the picker persists in the profile between prompts.

When grok.com is signed out, has no profile yet, or shows a Cloudflare check, `grok-web` exits with code 41 (with `--json`: `{"ok":false,"error":"relogin_required","reason":"..."}`). The bridge turns that into HTTP 503 with the error code `grok_relogin_required`, so agentgateway marks the target unhealthy and fails over: the tiers simply stop there, and `grok` goes to OpenRouter. A `grok-web` timeout (exit code 4) is 503 `cli_timeout`, as for `gemini-web`. Nothing recovers by itself: someone has to run `grok-web login` on the machine.

For an alerter, `grok-web` keeps `~/.grok-web-cli/auth-state.json` (mode 0600, written atomically). While a new login is needed it holds:

```json
{"status":"relogin_required","reason":"cloudflare_challenge","since":"2026-12-19T10:00:00.000Z","notified":false}
```

`reason` is `signed_out`, `cloudflare_challenge` or `no_profile`. An alerter reads the file, and if `status` is `relogin_required` and `notified` is `false`, sends one alert and sets `notified` to `true`. Later failures keep `since` and `notified`. After the next successful reply or login the file is reset to `{"status":"ok","lastOk":"..."}`. Timeouts and other errors do not change it. See `grok-web/README.md` for the details.

## Setup on macOS

The gateway and bridge are installed with the steps below. [agent-launcher](#install-agent-launcher) and [bot-broker](#install-bot-broker) are installed separately and only if you want them.

### Gateway and bridge

Requirements: Node.js 20 or later (`/opt/homebrew/bin/node`, or failing that the first `node` on your `PATH`, set `NODE_BIN` to choose another), Google Chrome, and the `claude` and `codex` CLIs signed in.

1. Install `gemini-web` and sign in once. The launcher is linked, not copied, so it always runs the code in this repository:

   ```sh
   cd gemini-web && npm ci --omit=dev
   mkdir -p ~/.local/bin && ln -sf "$PWD/gemini-web.sh" ~/.local/bin/gemini-web
   gemini-web login
   ```

   The same for `grok-web`:

   ```sh
   cd ../grok-web && npm ci --omit=dev
   ln -sf "$PWD/grok-web.sh" ~/.local/bin/grok-web
   grok-web login
   cd ..
   ```

2. Install the Solo Enterprise for agentgateway binary to `~/.agentgateway/bin/agentgateway`, following the `setup/install/binary` page of the docs.

3. Create the [env file](#env-file) and set the licence key.

4. Install the LaunchAgents:

   ```sh
   scripts/install-macos.sh
   ```

For a native installation, rerun `scripts/install-macos.sh` after pulling changes. It checks Node.js and the agentgateway binary, runs `npm ci --omit=dev` in `gemini-web` and `grok-web` where `node_modules` is missing, renders the plist templates for your home directory and this checkout, lints the results with `plutil -lint`, writes them to `~/Library/LaunchAgents/<label>.plist`, restarts the agents, stops and removes the retired `local.subscription-model-gateway.injector` agent if it is installed, stops the `gemini-web` and `grok-web` daemons so that they reload their code, and sets `~/.gemini-web-cli` and `~/.grok-web-cli` to mode 0700 with 0600 files (inside `~/.grok-web-cli/profile`, the browser profile, only the directory itself is touched). It does not read or print secrets.

The files in `launchd/` are templates with the placeholders `__HOME__`, `__REPO_DIR__`, `__NODE_BIN__` and `__NODE_DIR__`, which the install script replaces (escaped for XML) with your home directory, the checkout root and the Node.js path it found. If you move the checkout, run the script again. `scripts/install-macos.sh --render-only <dir>` only writes the rendered plists to `<dir>` and lints them, without installing anything.

The agentgateway configs use `__HOME__` and `__REPO_DIR__` in the same way. On each native start `run-agentgateway.sh` takes the `agentgateway.yaml` (or `agentgateway.no-openrouter.yaml`) in its parent directory, replaces the placeholders, fills in or removes the Vertex models (the placeholders `__VERTEX_CLAUDE_PROJECT__`, `__VERTEX_GEMINI_PROJECT__` and `__VERTEX_REGION__`), writes the result to `~/.config/agentgateway/run/agentgateway.runtime.yaml` (mode 0600, in a 0700 directory) and starts agentgateway with that file. Set `AGENTGATEWAY_CONFIG` to use a different source config, which is rendered the same way, or `AGENTGATEWAY_BIN` to use a different binary. `gemini-web.sh` and `grok-web.sh` run the `bin/gemini-web.js` and `bin/grok-web.js` beside them.

If you installed an earlier version of this repository, its two agents had personal labels of the form `com.<name>.cli-openai-bridge` and `com.<name>.agentgateway-cli`. The install script boots those out and removes their plists from `~/Library/LaunchAgents`, so that the old and new agents do not both bind the same ports.

### Install agent-launcher

Requirements: Python 3, any of `claude`, `codex` and `opencode` signed in, and the gateway running.

```sh
mkdir -p ~/.local/bin
cp scripts/agent-launcher ~/.local/bin/agent-launcher
chmod +x ~/.local/bin/agent-launcher
ln -sf agent-launcher ~/.local/bin/agent-loop
agent-launcher tiers
```

See [docs/agent-launcher.md](docs/agent-launcher.md) for options.

### Install bot-broker

Requirements: Python 3 (standard library only), and Tailscale if other machines need to reach it. The LaunchAgent is for macOS. If you already run grok-broker, read [Moving from grok-broker](bot-broker/README.md#moving-from-grok-broker) first.

1. Create the accounts and link the commands:

   ```sh
   cd bot-broker
   bin/broker-ctl init
   mkdir -p ~/.local/bin
   ln -sfn "$PWD/bin/broker-cli" ~/.local/bin/broker-cli
   ln -sfn "$PWD/bin/broker-ctl" ~/.local/bin/broker-ctl
   ln -sfn "$PWD/mcp_stdio.py" ~/.local/bin/bot-broker-mcp-stdio
   ```

   `init` creates the `personal` and `work` accounts and a gateway discovery credential. Tokens are written to `~/.local/share/bot-broker/tokens.local` (mode 0600).

2. Start it on `127.0.0.1:18797`, either with `python3 server.py` or with the [LaunchAgent](bot-broker/README.md#launchagent).

3. Add a route for each direction you want to send in. Sends are refused until a route exists. See [Routes and webhooks](bot-broker/README.md#routes-and-webhooks).

4. On each client, set the URL and that account's token. `broker-cli` is a single file with no dependencies, so it can be copied to another machine.

   ```sh
   export BOT_BROKER_URL=https://your-host.tailnet.ts.net:10000   # or http://127.0.0.1:18797 on the same Mac
   read -rs BOT_BROKER_TOKEN; export BOT_BROKER_TOKEN              # paste the token
   broker-cli inbox
   ```

5. Connect MCP clients as described in [bot-broker over MCP](#bot-broker-over-mcp).

Accounts can also pass files to each other (`broker-cli upload`, then `--attach` on a send or reply). By default a file is deleted once the receiver has downloaded it. See [Files](bot-broker/README.md#files).

### Running the gateway in OrbStack

After the initial macOS setup, start OrbStack and run these commands from the checkout. Leave the bridge LaunchAgent running. The two gateways share ports and the same SQLite database, so stop the native gateway first and disable it at login.

```sh
gateway="gui/$(id -u)/local.subscription-model-gateway.agentgateway"
launchctl bootout "$gateway"
launchctl disable "$gateway"
docker context use orbstack
scripts/deploy-orbstack.sh
```

The script renders `~/.config/agentgateway/run/container.yaml`. It uses [agentgateway/docker-compose.yml](agentgateway/docker-compose.yml) to validate the config, recreate the gateway and check `http://127.0.0.1:18790/v1/models`. Compose mounts the config directory at `/gateway/.config/agentgateway`. No plugin is built or mounted.

Run `scripts/deploy-orbstack.sh` again after changing the gateway config or env file. The macOS installer tries to start all its LaunchAgents. To switch back, stop the container first, run `launchctl enable "$gateway"` in the same shell and rerun `scripts/install-macos.sh`.

## Env file

Secrets live outside the repository in `~/.config/agentgateway/env`. `env.example` is a starting point:

```sh
(
  umask 077
  mkdir -p ~/.config/agentgateway
  cp env.example ~/.config/agentgateway/env
)
```

Then edit the copy: set `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY`, and either set `OPENROUTER_API_KEY` or delete that line. To use Vertex AI, uncomment and set the `VERTEX_` lines.

`run-agentgateway.sh` reads this file as data and never executes it. Compose also passes the env file to the container, so keep it specific to the gateway. The run script reads only `KEY=VALUE` lines for `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY`, `OPENROUTER_API_KEY`, `VERTEX_CLAUDE_PROJECT`, `VERTEX_GEMINI_PROJECT` and `VERTEX_REGION`. The value may be wrapped in single or double quotes, comments and blank lines are skipped, and every other line is ignored. Nothing from the file is printed. The script refuses to start, naming the file, if it is a symbolic link, is not owned by you, or can be accessed by group or others (`chmod 600` fixes the last). It also sets `umask 077`, so the SQLite database is created private.

`ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` is required. `OPENROUTER_API_KEY` is optional: without it `run-agentgateway.sh` starts the gateway with `agentgateway.no-openrouter.yaml` (unless `AGENTGATEWAY_CONFIG` is set), exports no placeholder key, and the CLI-backed models work as normal. Never put either key in `agentgateway.yaml` or commit them. The `.gitignore` excludes env files, keys and databases.

The Vertex settings are optional too:

| Variable | Meaning | When unset or empty |
| --- | --- | --- |
| `VERTEX_CLAUDE_PROJECT` | Google Cloud project for Claude on Vertex | `vertex-opus`, `vertex-sonnet`, `vertex-haiku` and their failover targets are left out |
| `VERTEX_GEMINI_PROJECT` | Google Cloud project for Gemini on Vertex | `vertex-gemini-flash` and its failover target are left out |
| `VERTEX_REGION` | Vertex region for all four models | `global` |

They can be set in the env file or in the environment of `run-agentgateway.sh`. A line in the env file wins over the environment, and an empty line such as `VERTEX_GEMINI_PROJECT=` switches that setting off. The values are written into the runtime config, so they may only contain letters, digits and `.`, `_`, `:`, `-`. With any other character the script refuses to start and names the variable without printing its value. This applies to whichever source config is used, including one set through `AGENTGATEWAY_CONFIG`; a config without the Vertex placeholders is not changed. Vertex needs Google Application Default Credentials that the LaunchAgent can read: run `gcloud auth application-default login` as the same user, which stores them under `~/.config/gcloud`.

## launchd

| Agent | Runs | Log |
| --- | --- | --- |
| `local.subscription-model-gateway.bridge` | the bridge on `127.0.0.1:18780` | `~/Library/Logs/cli-openai-bridge.log` |
| `local.subscription-model-gateway.agentgateway` | `run-agentgateway.sh` | `~/Library/Logs/agentgateway-cli.log` |

The bridge and agentgateway start at login and are restarted if they exit. The repository holds them as `launchd/<label>.plist.template`, and `scripts/install-macos.sh` renders and installs them. It also stops and removes the retired `local.subscription-model-gateway.token-sync` and `local.subscription-model-gateway.injector` agents if they are still installed.

To stop one: `launchctl bootout gui/$(id -u)/<label>`.

## Customising your config

The samples are `agentgateway/agentgateway.example.yaml` (a commented copy of the gateway config), `env.example` (the env file) and `claude-profiles.example.json` (the Claude accounts). The live gateway config is `agentgateway/agentgateway.yaml`. Common changes:

- **Drop a backend you do not use.** Remove its entries from `llm.models` and every failover target that names them under `llm.virtualModels`. Each virtual model must keep at least one target.
- **Switch Vertex AI on or off.** Set or remove `VERTEX_CLAUDE_PROJECT` and `VERTEX_GEMINI_PROJECT` in the env file. No edit to `agentgateway.yaml` is needed: the Vertex models stay in the file with their placeholders, and the run script removes them when no project is set. If you add a Vertex model of your own, keep each `llm.models` entry separated by blank lines and give it one of the project placeholders, so that the script can remove it.
- **Reorder failover.** Change the `priority` numbers of the targets in `virtualModels`. Lower numbers are tried first.
- **Change a Claude account's cap.** Edit `maxUsagePct` for the profile in `~/.config/agentgateway/claude-profiles.json`. `claude-profiles.example.json` shows the format and `cli-openai-bridge/README.md` has the exact rules.
- **Change the timeouts.** There are four, and each must stay longer than the one before it: the `--timeout` passed to the web CLIs (100 seconds), the bridge deadline (`BRIDGE_TIMEOUT_MS`, 120 seconds for the web CLIs, and `BRIDGE_IDLE_TIMEOUT_MS` 180 seconds idle and `BRIDGE_MAX_TIMEOUT_MS` 840 seconds hard cap for `claude` and `codex`), `backendRequestTimeout` (870 seconds) and `requestTimeout` (900 seconds). The last two are in `agentgateway.yaml` under `llm.policies.timeout`. Keep `health.eviction.duration` equal to `requestTimeout`.

After editing `agentgateway.yaml`:

1. Regenerate the variant without OpenRouter:

   ```sh
   node agentgateway/scripts/generate-no-openrouter.mjs
   ```

2. For OrbStack, run `scripts/deploy-orbstack.sh`. It validates and restarts the gateway. The remaining steps apply only to the native macOS gateway.

3. Render the placeholders into a scratch file. This picks the same config and the same Vertex settings that the gateway would start with and does not touch the running gateway:

   ```sh
   agentgateway/scripts/run-agentgateway.sh --render-only /tmp/agentgateway.check.yaml
   ```

4. Validate the rendered file with the agentgateway `--validate-only` option. A file that still contains `__HOME__`, `__REPO_DIR__` or a `__VERTEX_` placeholder is not a usable config, so validate the rendered file, not the one in the repository.

5. Restart:

   ```sh
   scripts/install-macos.sh
   ```

The gateway runs from the rendered copy in `~/.config/agentgateway/run`, so an edit to `agentgateway.yaml` takes effect only after a restart.

The sample below matches `agentgateway/agentgateway.example.yaml` exactly. The run script fills in the paths, listener addresses, bridge host and optional Vertex settings.

<details>
<summary>Sample agentgateway config (sanitised)</summary>

```yaml
# yaml-language-server: $schema=https://docs.solo.io/agentgateway/standalone/latest/reference/configuration/config.json
# agentgateway.example.yaml: a sample Solo Enterprise for agentgateway (standalone)
# config in front of cli-openai-bridge. It has the same settings as agentgateway.yaml
# with shorter comments. Copy it, edit the copy, and start the gateway with it:
#
#   AGENTGATEWAY_CONFIG=/path/to/your.yaml agentgateway/scripts/run-agentgateway.sh
#
# Or edit agentgateway.yaml itself and regenerate agentgateway.no-openrouter.yaml (see
# "Customising your config" in the README).
#
# Placeholders: run-agentgateway.sh replaces __HOME__ with your home directory and
# __REPO_DIR__ with the path of this checkout, writes the result to
# ~/.config/agentgateway/run/agentgateway.runtime.yaml and starts agentgateway with
# that file. Do not pass a file that still contains placeholders to agentgateway.
#
# Secrets: no licence key, API key or session key belongs in this file.
# ENTERPRISE_AGENTGATEWAY_LICENSE_KEY and OPENROUTER_API_KEY come from
# ~/.config/agentgateway/env (see env.example). This file needs OPENROUTER_API_KEY
# because of the or-* and image models. Remove those models and their failover targets
# to run without it.
#
# Vertex AI (optional): the vertex-* models take their project and region from
# VERTEX_CLAUDE_PROJECT, VERTEX_GEMINI_PROJECT and VERTEX_REGION (default global), which
# run-agentgateway.sh fills in. When a project variable is unset, the script removes
# the models that use it and their failover targets. Vertex authenticates with Google
# Application Default Credentials (gcloud auth application-default login).
#
# Layout:
#   - gateways: the OpenAI-compatible proxy on 127.0.0.1:18790 and the UI on
#     127.0.0.1:18791, both on loopback only.
#   - llm.models: one internal model per backend. The custom-provider models call
#     cli-openai-bridge on 127.0.0.1:18780, which needs no API key.
#   - llm.virtualModels: the aliases that clients request (super-high, high, medium,
#     low, grok), each with failover targets tried from priority 0 upwards. super-high
#     is the flagship tier: Claude Fable on both Claude accounts first (the bridge model
#     claude-opus-5-6), then codex-astra, vertex-opus, OpenRouter and grok-web. high
#     stays on Opus, so everyday work does not use the Fable allowance.
#   - A 429 or 5xx evicts a target for 900s, the same as requestTimeout, and the retry
#     policy moves the request to the next priority. retry.backoff is 1s, so the
#     eviction is in place before the retry picks a target. retry.attempts is 15.

# Native listeners use loopback. Compose publishes the container ports on loopback only.
config:
  adminAddr: "__BIND_ADDRESS__:15000"
  statsAddr: "__BIND_ADDRESS__:15020"
  # SQLite store for the UI's Analytics and Logs. The run script creates the directory
  # and replaces __HOME__ with your home directory.
  database:
    url: sqlite://__HOME__/.config/agentgateway/data.db
  # Cost catalog sources merge in order, later ones win. This overlay prices the
  # CLI-backed models at zero: they run on subscriptions, not per-token billing.
  # __REPO_DIR__ becomes the path of your checkout.
  modelCatalog:
    - file: __REPO_DIR__/agentgateway/costs-local-zero.json

gateways:
  cli:
    bindAddress: __BIND_ADDRESS__
    port: 18790
  # Dedicated gateway for the enterprise UI.
  ui:
    bindAddress: __BIND_ADDRESS__
    port: 18791
  # Dedicated gateway for the native MCP hub (/mcp and /sse).
  mcp:
    bindAddress: __BIND_ADDRESS__
    port: 18792

ui:
  gateways:
    - ui

# BEGIN mcp
# Optional native MCP hub on port 18792 (/mcp and /sse). Rendered by
# run-agentgateway.sh when ~/.config/agentgateway/mcp-targets.yaml exists
# or MCP_TARGET_URL is set.
__MCP_BLOCK__
# END mcp

llm:
  gateways:
    - cli

  policies:
    retry:
      attempts: 15
      codes: [429, 500, 502, 503, 504]
      # Short pause before each retry, so the eviction worker has moved the failed
      # target out of the active set and the retry goes to the next priority.
      backoff: 1s
    # Timeout hierarchy: the bridge stops claude and codex after 180s idle (840s hard cap) and gemini-web
    # and grok-web after 120s, and answers 503; each backend attempt may take 330s,
    # and the whole request, across all retries, may take 900s.
    timeout:
      requestTimeout: 900s
      backendRequestTimeout: 870s

  # One entry per backend model. Remove the entries of a backend you do not use,
  # together with the failover targets that name them under virtualModels.
  models:
    # --- cli-openai-bridge: Gemini CLI -------------------------------------
    - name: gemini-carbon
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: gemini-carbon
        baseUrl: http://__BRIDGE_HOST__:18780/gemini/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gemini-neon
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: gemini-neon
        baseUrl: http://__BRIDGE_HOST__:18780/gemini/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gemini-hydrogen
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: gemini-hydrogen
        baseUrl: http://__BRIDGE_HOST__:18780/gemini/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- cli-openai-bridge: Claude CLI -------------------------------------
    - name: claude-opus
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-opus
        baseUrl: http://__BRIDGE_HOST__:18780/claude/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-sonnet
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-sonnet
        baseUrl: http://__BRIDGE_HOST__:18780/claude/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-fable
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-fable
        baseUrl: http://__BRIDGE_HOST__:18780/claude/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- cli-openai-bridge: Claude CLI, profile "primary" -------------------------
    - name: claude-primary-opus
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-opus
        baseUrl: http://__BRIDGE_HOST__:18780/claude/primary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-primary-sonnet
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-sonnet
        baseUrl: http://__BRIDGE_HOST__:18780/claude/primary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-primary-fable
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-opus-5-6
        baseUrl: http://__BRIDGE_HOST__:18780/claude/primary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- cli-openai-bridge: Claude CLI, profile "secondary" -------------------------
    - name: claude-secondary-opus
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-opus
        baseUrl: http://__BRIDGE_HOST__:18780/claude/secondary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-secondary-sonnet
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-sonnet
        baseUrl: http://__BRIDGE_HOST__:18780/claude/secondary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: claude-secondary-fable
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-opus-5-6
        baseUrl: http://__BRIDGE_HOST__:18780/claude/secondary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- cli-openai-bridge: Codex CLI --------------------------------------
    - name: codex-astra
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: codex-astra
        baseUrl: http://__BRIDGE_HOST__:18780/codex/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- cli-openai-bridge: grok-web (grok.com), last failover priority ------
    - name: grok-web-expert
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: grok-web-expert
        baseUrl: http://__BRIDGE_HOST__:18780/grok/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: grok-web-fast
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: grok-web-fast
        baseUrl: http://__BRIDGE_HOST__:18780/grok/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- Anthropic native OAuth / API-key passthrough (tool-capable) -------
    # No apiKey is configured: agentgateway forwards the client's own Claude
    # OAuth token (Authorization: Bearer sk-ant-oat...) or Anthropic API key.
    - name: anthropic-oauth-fable
      visibility: internal
      provider: anthropic
      params:
        model: claude-opus-5-6
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: anthropic-oauth-opus
      visibility: internal
      provider: anthropic
      params:
        model: claude-opus-5-6
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: anthropic-oauth-sonnet
      visibility: internal
      provider: anthropic
      params:
        model: claude-sonnet-5-6
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: anthropic-oauth-haiku
      visibility: internal
      provider: anthropic
      params:
        model: claude-haiku-4-5
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # Direct client passthrough for native Anthropic model IDs sent by Claude Code
    # (for example claude-sonnet-5-5 or claude-haiku-4-5-20251001). No apiKey is set,
    # so agentgateway forwards the client's own Claude OAuth token or API key.
    - name: "claude-haiku-*"
      provider: anthropic

    - name: "claude-sonnet-*"
      provider: anthropic

    - name: "claude-opus-*"
      provider: anthropic

    - name: "claude-fable-*"
      provider: anthropic

    # --- Google Vertex AI (optional, after the subscriptions, before OpenRouter) ---
    # Claude on Vertex, kept only when VERTEX_CLAUDE_PROJECT is set (see env.example).
    # auth.gcp.type accessToken uses Google Application Default Credentials.
    - name: vertex-opus
      visibility: internal
      provider: vertex
      params:
        model: claude-opus-5-5
        vertexProject: __VERTEX_CLAUDE_PROJECT__
        vertexRegion: __VERTEX_REGION__
      auth:
        gcp:
          type: accessToken
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: vertex-sonnet
      visibility: internal
      provider: vertex
      params:
        model: claude-sonnet-5
        vertexProject: __VERTEX_CLAUDE_PROJECT__
        vertexRegion: __VERTEX_REGION__
      auth:
        gcp:
          type: accessToken
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: vertex-haiku
      visibility: internal
      provider: vertex
      params:
        model: claude-haiku-4-5
        vertexProject: __VERTEX_CLAUDE_PROJECT__
        vertexRegion: __VERTEX_REGION__
      auth:
        gcp:
          type: accessToken
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # Gemini on Vertex (publisher prefix google/), kept only when VERTEX_GEMINI_PROJECT
    # is set.
    - name: vertex-gemini-flash
      visibility: internal
      provider: vertex
      params:
        model: google/gemini-2.5-flash
        vertexProject: __VERTEX_GEMINI_PROJECT__
        vertexRegion: __VERTEX_REGION__
      auth:
        gcp:
          type: accessToken
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- OpenRouter overflow (internal, after the CLIs and Vertex, before grok-web) --
    - name: or-high
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-opus-5.6
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: or-medium
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-sonnet-5.6
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: or-low
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-sonnet-5.6
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # OpenRouter steps of super-high: Claude Fable, then Gemini.
    - name: or-super-high-fable
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-opus-5.6
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: or-super-high-gemini
      visibility: internal
      provider: openrouter
      params:
        model: google/gemini-4-carbon
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # Second target of the public "grok" virtual model, behind grok-web-expert.
    - name: or-grok
      visibility: internal
      provider: openrouter
      params:
        model: x-ai/grok-4.7
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    # --- OpenRouter model requestable directly -----------------------------
    - name: image
      visibility: public
      provider: openrouter
      params:
        model: google/gemini-nano-banana-3
        apiKey: "$OPENROUTER_API_KEY"

  # Tier aliases and the grok alias. Virtual model names are what clients request;
  # failover targets are concrete llm.models entries, lower priority first. Change the
  # priority numbers to change the order in which the backends are tried.
  virtualModels:
    # Flagship tier, requested explicitly: Claude Fable first, on both Claude accounts.
    # It does not start with gemini-web. high stays on Opus, so everyday work does not
    # use the Fable allowance.
    - name: super-high
      routing:
        failover:
          targets:
            - model: claude-primary-fable
              priority: 0
            - model: claude-secondary-fable
              priority: 1
            - model: codex-astra
              priority: 2
            - model: vertex-opus
              priority: 3
            - model: or-super-high-fable
              priority: 4
            - model: or-super-high-gemini
              priority: 5
            - model: grok-web-expert
              priority: 6

    - name: high
      routing:
        failover:
          targets:
            - model: gemini-carbon
              priority: 0
            - model: claude-primary-opus
              priority: 1
            - model: claude-secondary-opus
              priority: 2
            - model: codex-astra
              priority: 3
            - model: vertex-opus
              priority: 4
            - model: or-high
              priority: 5
            - model: grok-web-expert
              priority: 6

    - name: medium
      routing:
        failover:
          targets:
            - model: gemini-neon
              priority: 0
            - model: claude-primary-sonnet
              priority: 1
            - model: claude-secondary-sonnet
              priority: 2
            - model: codex-astra
              priority: 3
            - model: vertex-sonnet
              priority: 4
            - model: or-medium
              priority: 5
            - model: grok-web-expert
              priority: 6

    - name: low
      routing:
        failover:
          targets:
            - model: gemini-hydrogen
              priority: 0
            - model: claude-primary-sonnet
              priority: 1
            - model: claude-secondary-sonnet
              priority: 2
            - model: codex-astra
              priority: 3
            - model: vertex-haiku
              priority: 4
            - model: vertex-gemini-flash
              priority: 5
            - model: or-low
              priority: 6
            - model: grok-web-expert
              priority: 7

    # Explicit Grok: grok.com through grok-web first, OpenRouter as the fallback.
    - name: grok
      routing:
        failover:
          targets:
            - model: grok-web-expert
              priority: 0
            - model: or-grok
              priority: 1

    # Adaptive routing (ent_auto_router, Solo Enterprise for agentgateway).
    # routing.auto currently has to target concrete llm.models entries: a target that
    # is itself a virtual model, such as a failover tier, is rejected by validation
    # ("virtual model target <name> does not match any llm.models entry"). So these
    # two pick between single models and do not fail over on their own.
    # auto is for clients that do not send Anthropic credentials (kagent, bots,
    # model routers). It moves from the cheapest to the most capable model.
    - name: auto
      routing:
        auto:
          classifier: none
          models:
            - model: gemini-hydrogen
            - model: gemini-neon
            - model: claude-primary-opus

    # claude-auto is for Claude Code over the Anthropic passthrough models, which
    # forward the client's own Claude subscription login.
    - name: claude-auto
      routing:
        auto:
          classifier: none
          models:
            - model: anthropic-oauth-haiku
            - model: anthropic-oauth-sonnet
            - model: anthropic-oauth-opus

    # Tool-capable tiers for Claude Code and other clients that send their own
    # Anthropic credential. The anthropic-oauth-* models forward the client's own
    # Claude subscription login to api.anthropic.com, then fail over to Vertex AI
    # and OpenRouter on 429 or 5xx.
    - name: oauth-tools-super-high
      routing:
        failover:
          targets:
            - model: anthropic-oauth-fable
              priority: 0
            - model: vertex-opus
              priority: 1
            - model: or-super-high-fable
              priority: 2
            - model: or-super-high-gemini
              priority: 3

    - name: oauth-tools-high
      routing:
        failover:
          targets:
            - model: anthropic-oauth-opus
              priority: 0
            - model: vertex-opus
              priority: 1
            - model: or-high
              priority: 2

    - name: oauth-tools-medium
      routing:
        failover:
          targets:
            - model: anthropic-oauth-sonnet
              priority: 0
            - model: vertex-sonnet
              priority: 1
            - model: or-medium
              priority: 2

    - name: oauth-tools-low
      routing:
        failover:
          targets:
            - model: anthropic-oauth-haiku
              priority: 0
            - model: vertex-haiku
              priority: 1
            - model: vertex-gemini-flash
              priority: 2
            - model: or-low
              priority: 3

    # Diagnostic pin: the Anthropic passthrough model only, no fallback.
    - name: pin-claude-passthrough
      routing:
        failover:
          targets:
            - model: anthropic-oauth-sonnet
              priority: 0

    - name: pin-gcp
      routing:
        failover:
          targets:
            - model: vertex-sonnet
              priority: 0

    - name: pin-gcp-gemini
      routing:
        failover:
          targets:
            - model: vertex-gemini-flash
              priority: 0

    - name: pin-or
      routing:
        failover:
          targets:
            - model: or-medium
              priority: 0

    # Tool-capable tiers for clients without Anthropic credentials (e.g. curl,
    # OpenCode, custom agents): Vertex AI first, OpenRouter second.
    - name: tools-super-high
      routing:
        failover:
          targets:
            - model: vertex-opus
              priority: 0
            - model: or-super-high-fable
              priority: 1
            - model: or-super-high-gemini
              priority: 2
            - model: claude-primary-fable
              priority: 3

    - name: tools-high
      routing:
        failover:
          targets:
            - model: vertex-opus
              priority: 0
            - model: or-high
              priority: 1
            - model: claude-primary-opus
              priority: 2

    - name: tools-medium
      routing:
        failover:
          targets:
            - model: vertex-sonnet
              priority: 0
            - model: or-medium
              priority: 1
            - model: claude-primary-sonnet
              priority: 2

    - name: tools-low
      routing:
        failover:
          targets:
            - model: vertex-haiku
              priority: 0
            - model: vertex-gemini-flash
              priority: 1
            - model: or-low
              priority: 2
            - model: gemini-hydrogen
              priority: 3

    # Codex CLI and other Responses-only clients: request these names explicitly.
    - name: responses-super-high
      routing:
        failover:
          targets:
            - model: or-super-high-fable
              priority: 0

    - name: responses-high
      routing:
        failover:
          targets:
            - model: or-high
              priority: 0

    - name: responses-medium
      routing:
        failover:
          targets:
            - model: or-medium
              priority: 0

    - name: responses-low
      routing:
        failover:
          targets:
            - model: or-low
              priority: 0
```

</details>

## Anthropic Messages API and Claude Code

The `cli` gateway on `127.0.0.1:18790` also serves the Anthropic Messages API: `POST /v1/messages` (plain or streaming) and `POST /v1/messages/count_tokens`.

Claude Code sends its own subscription login. The `anthropic-oauth-*` models and the `claude-haiku-*`, `claude-sonnet-*`, `claude-opus-*` and `claude-fable-*` wildcard models are `provider: anthropic` models with no `apiKey`, so agentgateway forwards the client's own Claude OAuth token or API key to `api.anthropic.com`. The gateway keeps no Claude token of its own. The `oauth-tools-<tier>` tiers start at the matching `anthropic-oauth-*` model and fail over to Vertex AI and OpenRouter on 429 or 5xx.

### Claude Code setup

Point Claude Code at the gateway and let it use its own login:

```sh
export ANTHROPIC_BASE_URL="http://127.0.0.1:18790"
unset ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY
claude
```

Do not set `ANTHROPIC_AUTH_TOKEN` to a placeholder: the passthrough models forward it to Anthropic, which answers 401, and a 401 is not retried. `agent-launcher` sets this environment for every claude launch. See [native CLI gateway setup](docs/native-cli-gateway.md) for Claude Code, OpenCode and Codex.

To use the MCP hub from Claude Code:

```sh
claude mcp add --transport http --scope user agentgateway http://127.0.0.1:18792/mcp
claude mcp list
```

## MCP gateway

The config defines a third gateway, `mcp`, on `127.0.0.1:18792`, which serves `/mcp` and `/sse`. agentgateway federates the configured MCP servers into one virtual MCP server, so Claude Code, Codex, OpenCode and other MCP clients can share it.

The MCP block is optional. `run-agentgateway.sh` adds it only when MCP targets are configured, in this order:

1. The file named by `MCP_TARGETS_FILE`, if set.
2. `~/.config/agentgateway/mcp-targets.yaml`, if it exists and is not empty.
3. `MCP_TARGET_URL` in the env file, with an optional `MCP_TARGET_NAME` (default `remote`), which becomes one Streamable HTTP target.

The targets file holds the list items that go under `mcp.targets`, for example:

```yaml
    - name: "docs"
      mcp:
        host: "https://example.com/mcp"
```

Keep this file outside the repository, because it can name private servers.

To expose the hub to your tailnet over HTTPS:

```sh
tailscale serve --bg --https=8450 http://127.0.0.1:18792
```

Clients then connect to `https://<your-tailnet-host>:8450/mcp`. Like the proxy and the UI, this port has no authentication of its own, so restrict it with Tailscale grants or ACLs.

### bot-broker over MCP

MCP clients can reach [bot-broker](bot-broker/README.md) in two ways. The examples use `your-host.tailnet.ts.net` for your own host name.

| URL | Path | Tool names |
| --- | --- | --- |
| `https://your-host.tailnet.ts.net:8450/mcp` | the federated hub on this gateway | `bot-broker_broker_*` |
| `https://your-host.tailnet.ts.net:10000/mcp` | a dedicated listener straight to the broker on 18797 | `broker_*` |

Both need your account token in `X-Broker-Token`.

#### Federated hub on 8450

1. Write the discovery credential to a file the gateway can read, without displaying it:

   ```sh
   (umask 077; sed -n 's/^gateway_discovery=//p' ~/.local/share/bot-broker/tokens.local \
     | tr -d '\n' > ~/.config/agentgateway/bot-broker-discovery.key)
   ```

2. Add this to `~/.config/agentgateway/mcp-targets.yaml`, keeping any targets already there. This version is for the gateway in OrbStack:

   ```yaml
       - name: bot-broker
         mcp:
           host: http://host.docker.internal:18797/mcp
         policies:
           backendAuth:
             key:
               file: /gateway/.config/agentgateway/bot-broker-discovery.key
   ```

   For a gateway running directly on macOS, use `http://127.0.0.1:18797/mcp` as the host and `<your-home>/.config/agentgateway/bot-broker-discovery.key` as the file.

3. Re-render and restart the gateway (`scripts/deploy-orbstack.sh` for OrbStack, `scripts/install-macos.sh` for native), then share the hub:

   ```sh
   tailscale serve --bg --https=8450 http://127.0.0.1:18792
   ```

The hub offers ten tools:

| Tool | Purpose |
| --- | --- |
| `bot-broker_broker_send` | Send a job over a configured route. |
| `bot-broker_broker_reply` | Receiver only. Complete, fail or ask for approval. |
| `bot-broker_broker_approve` | Sender only. Approve or reject a waiting plan. |
| `bot-broker_broker_status` | Read one of your jobs. |
| `bot-broker_broker_inbox` | List your incoming and outgoing jobs. |
| `bot-broker_broker_approvals` | List jobs waiting for approval. |
| `bot-broker_broker_health` | Health check. |
| `bot-broker_broker_upload_file` | Upload a file (25 MiB max) for another account. |
| `bot-broker_broker_get_file` | File metadata; small images come back inline. |
| `bot-broker_broker_delete_file` | Delete a file you sent or received. |

agentgateway adds the `bot-broker_` prefix when the hub has more than one target. With bot-broker as the only target the names are `broker_*`.

The gateway replaces `Authorization` with the discovery credential, so a bearer token does not survive this path: send `X-Broker-Token`. The discovery credential allows `initialize`, `ping` and `tools/list` only. Every tool call needs a valid account token.

#### Dedicated listener on 10000

```sh
tailscale serve --bg --https=10000 http://127.0.0.1:18797
```

This listener does not pass through agentgateway. For a bot outside your tailnet, use `tailscale funnel` in place of `tailscale serve`, which publishes the broker to the internet without rate limiting.

#### Client configuration

For Claude Code, using the token read into `BOT_BROKER_TOKEN` as above:

```sh
claude mcp add --transport http --scope user bot-broker https://your-host.tailnet.ts.net:10000/mcp \
  --header "X-Broker-Token: $BOT_BROKER_TOKEN"
```

To use the hub, replace the URL with `https://your-host.tailnet.ts.net:8450/mcp`. Claude Code stores the header value in its own config file.

For clients that only start local processes, use the stdio wrapper:

```json
{"mcpServers": {"bot-broker": {
  "command": "/path/to/bot-broker-mcp-stdio",
  "env": {"BOT_BROKER_URL": "http://127.0.0.1:18797", "BOT_BROKER_TOKEN": "<account token>"}}}}
```

## Tailscale serve

Expose the proxy and the UI to your tailnet over HTTPS, without opening either to the public internet:

```sh
tailscale serve --bg --https=8448 http://127.0.0.1:18790   # proxy
tailscale serve --bg --https=8449 http://127.0.0.1:18791   # UI
tailscale serve --bg --https=8450 http://127.0.0.1:18792   # MCP hub
tailscale serve status
```

Use the HTTPS addresses printed by `tailscale serve status`. Append `/v1` to the proxy address on port 8448. The UI uses port 8449.

Note: as configured here, neither the proxy nor the UI has any authentication of its own. Once served this way, every device and user that your tailnet access controls allow to reach these ports can use the models and change the gateway through the UI. Access control is entirely the tailnet's, so restrict both ports with Tailscale grants or ACLs. Tailscale is not required: to publish the proxy another way, such as behind a DNS name on a public address, first add authentication for incoming requests to the gateway config (API keys, JWT, OIDC or `extAuthz`).

## Running tests

```sh
node --test cli-openai-bridge/test/*.test.js
node --test gemini-web/test/*.test.js
node --test grok-web/test/*.test.js
python3 -m unittest discover -s scripts -p 'test_*.py'
(cd bot-broker && python3 -m unittest discover -s tests)
(cd grok-broker && python3 -m unittest discover -s tests)
```

No test suite calls the real CLIs or a real browser session, and none needs port 18780 to be free.

## Smoke test

`scripts/smoke-test.sh` checks the running stack end to end and prints one `PASS` or `FAIL` line per check: each backend through the bridge (`gemini-carbon`, `gemini-neon`, `gemini-hydrogen`, `claude-opus`, `claude-sonnet`, `codex-astra`, `grok-web-expert`, `grok-web-fast`), `claude-opus` and `claude-sonnet` on the `primary` and `secondary` Claude profiles (a profile that is not configured or is closed by its usage gate is reported as `SKIP`), the profile status endpoint, the tiers `high`, `medium` and `low` and the `grok` alias through the gateway (for `grok` it reports which backend model answered), streaming on `low`, the UI and the model list (which must include `super-high`, no prompt is sent to `super-high`, so the smoke test does not use the Claude Fable allowance). For the gateway and the UI it tries Tailscale first: `SMOKE_TAILSCALE_GATEWAY_URL` and `SMOKE_TAILSCALE_UI_URL` if set, otherwise `https://<this machine's tailnet name>:8448` and `:8449`, taken from `tailscale status --json` when the `tailscale` CLI is installed. Without a Tailscale URL, or when it cannot be reached, it uses `127.0.0.1:18790` and `127.0.0.1:18791`. `GATEWAY_URL` and `UI_URL` override all of this. It exits non-zero if any check fails. It sends real prompts, so it uses a little subscription quota.
