# subscription-model-gateway

My scripts use my Gemini, Claude, Codex and Grok subscriptions through one OpenAI-compatible endpoint on my Mac. The bridge runs the CLIs with their existing logins. I can change which account gets tried first, cap a second account and choose whether to pay per token through Vertex AI or OpenRouter if a CLI fails.

The supplied config is for Solo Enterprise for agentgateway. I run the gateway in OrbStack for automatic tier selection, quota checks and login alerts. You can also run it directly on macOS without the plugin. Open-source agentgateway can use the same [bridge endpoints](cli-openai-bridge/README.md) with its own config.

## Documentation

- [Setup guide for macOS](docs/setup.md)
- [Routing Vertex AI through a corporate gateway](docs/vertex-corporate-gateway.md)
- [Native CLI gateway: claude, opencode and codex through one endpoint, with gateway-owned Claude accounts](docs/native-cli-gateway.md)
- [Rendered native config example](agentgateway/agentgateway.rendered.example.yaml)
- [Claude profiles example](claude-profiles.example.json)
- [Agent skill for setting up the gateway](skills/setup-subscription-model-gateway/SKILL.md)

## Architecture

![Architecture overview](docs/architecture.svg)

- **On the Mac.** Clients call `http://127.0.0.1:18790/v1`. Compose publishes the proxy, UI, admin and stats ports on loopback only. The bridge listens on `127.0.0.1:18780`.
- **In OrbStack.** The Rust plugin chooses a tier for `auto` and checks the quota. For each permitted request, agentgateway tries the targets for the alias in order. It calls the bridge for CLI targets and contacts Vertex AI and OpenRouter directly when configured.
- **One CLI run per bridge attempt.** `cli-openai-bridge` turns each chat completion into one run of `gemini-web`, `claude`, `codex` or `grok-web`, with a route and a queue per backend, and reports every failure as an HTTP status that agentgateway can act on.
- **Fail-closed usage gating.** A Claude profile with a usage cap is checked through the CLI's `get_usage` request, which uses no tokens. At the cap, on overage, or without a fresh reading the bridge answers 503 at once, so the request moves to the next target and the account is not run past its limit.
- **Timeout hierarchy.** The web CLIs time out after 100 seconds and the bridge stops them after 120. The bridge stops `claude` and `codex` after 180 seconds without output (`BRIDGE_IDLE_TIMEOUT_MS`), and every stdout or stderr chunk resets that timer, with a hard cap of 840 seconds (`BRIDGE_MAX_TIMEOUT_MS`). The gateway allows 870 seconds per attempt and 900 seconds for the whole request.
- **Zero-cost catalogue.** `costs-local-zero.json` overlays the built-in cost catalogue and prices the CLI-backed models at 0, because they run on subscriptions.

| Directory | Contents |
| --- | --- |
| `cli-openai-bridge/` | Node.js bridge that runs each chat completion through a local CLI. No npm dependencies. |
| `gemini-web/` | `gemini-web` CLI, which drives gemini.google.com with Playwright and a local browser profile. |
| `grok-web/` | `grok-web` CLI, which drives grok.com the same way. |
| `agentgateway/` | Gateway configs, `docker-compose.yml` and `scripts/run-agentgateway.sh`. |
| `plugins/subscription-router/` | Native Rust plugin and Dockerfile for the Linux build. |
| `launchd/` | LaunchAgent templates for the bridge, agentgateway and the Claude token sync. |
| `scripts/` | `install-macos.sh`, which renders, installs and restarts the LaunchAgents, `deploy-orbstack.sh`, `smoke-test.sh`, `sync-claude-oauth-tokens.mjs` and `verify-native-cli.py`. |
| `env.example`, `claude-profiles.example.json` | Samples for the two files that live in `~/.config/agentgateway`. |

The checkout can live in any directory. The LaunchAgents, the run script and the `gemini-web` and `grok-web` launchers all run the code in the checkout that `scripts/install-macos.sh` was run from.

For remote access I use [Tailscale Serve](#tailscale-serve). Neither the proxy nor the UI checks who is calling it.

### Request and failover flow

![Request and failover sequence](docs/request-sequence.svg)

The client sends `POST /v1/chat/completions` with `"model": "auto"` and `X-Task-Kind: code`. The plugin selects `high`. The primary Claude profile is open and there is no manual cap, so the request can go ahead.

1. agentgateway sends the request to the bridge for `gemini-carbon` (priority 0). The CLI fails or times out, the bridge answers 503, and agentgateway evicts the target for 900 seconds and retries.
2. `claude-primary-opus` (priority 1) is rate limited or fails. It is evicted in the same way.
3. `claude-secondary-opus` (priority 2) is at its usage cap, so the gate is closed. The bridge answers 503 at once without starting the CLI, and the target is evicted.
4. `codex-astra` (priority 3) answers. agentgateway records the request and its cost in SQLite (0 for a subscription CLI) and returns 200 to the client.

If Codex also fails, the remaining targets are Vertex AI and OpenRouter when configured, then `grok-web`.

## The subscription-router plugin

The [native Rust plugin](plugins/subscription-router/) runs inside Solo Enterprise for agentgateway. Solo signs its macOS binary with Hardened Runtime and library validation enabled. An unsigned third-party `.dylib` has no matching Team ID, so macOS refuses to load it. The native Mac start script leaves the plugin out of the rendered config.

I run `agentgateway-enterprise:2026.12.2` in an OrbStack Linux container on the Mac. It loads the Linux `.so` and reaches the host bridge at `http://host.docker.internal:18780`. The bridge stays on loopback and the CLI logins and browser profiles stay on the Mac.

### Choosing a tier automatically

Send `"model": "auto"` to `POST /v1/chat/completions` or `POST /v1/responses`. The plugin uses the first rule that matches.

1. `X-Task-Kind` takes precedence. For example, `review` selects `super-high`, `code` selects `high`, `summarise` selects `medium` and `triage` selects `low`. Set `taskKindTiers` to add or change a mapping.
2. `X-Caller` selects the tier you set for that caller in `callerTiers`. The sample has no caller mappings.
3. Otherwise the plugin estimates prompt complexity. Tools, more than 12,000 characters or at least two fenced code blocks select `high`. A plain prompt of 1 to 299 characters without code fences selects `low`. Everything else goes to `medium`.

The `X-Subscription-Router-Tier` response header tells you which tier was used. You can still request an alias directly. The plugin inspects bodies up to 2 MiB in the supplied config.

### Centralised subscription quota checks

The plugin checks both automatic and explicit model requests before agentgateway tries any target. To stop requests to `low`, put this in `~/.config/agentgateway/quota-state.json`.

```json
{"cappedModels": {"low": "reason"}, "maxUsagePct": 95}
```

Replace `reason` with your reason for the cap. Remove the entry to allow the tier again. The plugin picks up changes without a restart.

For tiers listed in `modelProfiles`, the plugin polls `quotaStatusUrl` (`http://host.docker.internal:18780/claude/profiles/status`) on demand with a 30-second TTL. A profile counts as exhausted if it is closed or either its five-hour or seven-day usage reaches `maxUsagePct`. The sample gates each of the four tiers only when both Claude profiles are exhausted. This stops **all** targets for that tier, including Gemini and Codex. Remove the tier from `modelProfiles` to keep those fallbacks available.

The poll fails open. If it fails, the plugin discards the old reading and tries again after 30 seconds. Manual caps still apply and the bridge still fails closed for a capped Claude account without a fresh reading.

A blocked request returns HTTP 503 with `x-subscription-router-gated: manual-cap` or `x-subscription-router-gated: profiles-exhausted` and `Retry-After: 60`. No CLI runs.

### Alerts when a login expires

Set `SUBSCRIPTION_ROUTER_ALERT_WEBHOOK` in `~/.config/agentgateway/env` and redeploy. The plugin immediately posts JSON for HTTP 401 or 403, or for a 502 or 503 whose body contains a sign-in error such as `relogin_required`. Its own quota responses never trigger alerts.

For Bearer authentication, set `SUBSCRIPTION_ROUTER_ALERT_WEBHOOK_TOKEN` in the same environment file and redeploy. Keep the token in the environment only, never in YAML. The optional `alertWebhookTokenEnv` setting names a different environment variable if needed. At startup the plugin trims the value and omits the `Authorization` header if the variable is unset or blank.

```json
{
  "event": "auth_expiry",
  "backend": "custom",
  "model": "high",
  "status": 503,
  "detail": "login required",
  "timestamp": "2026-12-01T12:00:00Z"
}
```

Use a trusted endpoint as `detail` can include part of the error response. With `alertCooldownSeconds: 0`, the plugin records delivery in `~/.config/agentgateway/alert-state.json` and suppresses repeats for that backend and model across restarts. Sign in again on the Mac. The next HTTP 200 for the same pair clears the record automatically, so a later expiry sends a new alert.

## Solo Enterprise for agentgateway

`agentgateway/agentgateway.yaml` targets standalone [Solo Enterprise for agentgateway](https://docs.solo.io/agentgateway/standalone/latest/) v2026.12.2.

- Gateway `cli` on `127.0.0.1:18790` serves the OpenAI paths, such as `POST /v1/chat/completions`.
- Gateway `ui` on `127.0.0.1:18791` serves the enterprise UI.
- A SQLite database at `~/.config/agentgateway/data.db` backs the UI's Analytics and Logs pages.
- Admin and stats listeners are on `127.0.0.1:15000` and `127.0.0.1:15020`.

Once the quota check passes, agentgateway tries the targets for the chosen alias in this order.

| Alias | Tried in order |
| --- | --- |
| `super-high` | `claude-primary-fable`, `claude-secondary-fable` (both Claude Fable, `claude-fable-5-2`), `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-fable-5.2` (`or-super-high-fable`), OpenRouter `google/gemini-4-carbon` (`or-super-high-gemini`), `grok-web-expert` |
| `high` | `gemini-carbon`, `claude-primary-opus`, `claude-secondary-opus`, `codex-astra`, Vertex `claude-opus-5-5` (`vertex-opus`, optional), OpenRouter `anthropic/claude-opus-5.5`, `grok-web-expert` |
| `medium` | `gemini-neon`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-sonnet-5` (`vertex-sonnet`, optional), OpenRouter `anthropic/claude-sonnet-5.5`, `grok-web-expert` |
| `low` | `gemini-hydrogen`, `claude-primary-sonnet`, `claude-secondary-sonnet`, `codex-astra`, Vertex `claude-haiku-4-5` (`vertex-haiku`, optional), Vertex `google/gemini-2.5-flash` (`vertex-gemini-flash`, optional), OpenRouter `anthropic/claude-sonnet-5.5`, `grok-web-expert` |
| `image` | OpenRouter `google/gemini-nano-banana-3` (direct) |
| `grok` | `grok-web-expert`, OpenRouter `x-ai/grok-4.7` |

Use `super-high` for planning, architecture, debugging and reviews. It tries Claude Fable on both accounts before Codex. The bridge passes the fixed model ID `claude-fable-5-2` to Claude. The `high` tier uses Opus for Claude requests, so everyday coding does not use the Fable allowance.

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

### Running the gateway in OrbStack

After the initial macOS setup, start OrbStack and run these commands from the checkout. Leave the bridge LaunchAgent running. The two gateways share ports and the same SQLite database, so stop the native gateway first and disable it at login.

```sh
gateway="gui/$(id -u)/local.subscription-model-gateway.agentgateway"
launchctl bootout "$gateway"
launchctl disable "$gateway"
docker context use orbstack
scripts/deploy-orbstack.sh
```

The script renders `~/.config/agentgateway/run/container.yaml`, builds the Linux plugin for the Docker engine's architecture with Buildx and installs it in `~/.config/agentgateway/plugins/`. It uses [agentgateway/docker-compose.yml](agentgateway/docker-compose.yml) to validate the config, recreate the gateway and check `http://127.0.0.1:18790/v1/models`. Compose mounts the config directory at `/gateway/.config/agentgateway` and the plugin directory read-only at `/plugins`.

Run `scripts/deploy-orbstack.sh` again after changing the gateway config, plugin or env file. The macOS installer tries to start all its LaunchAgents. To switch back, stop the container first, run `launchctl enable "$gateway"` in the same shell and rerun `scripts/install-macos.sh`.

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

`run-agentgateway.sh` reads this file as data and never executes it. Compose also passes the env file to the container, so keep it specific to the gateway. The run script reads only `KEY=VALUE` lines for `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY`, `OPENROUTER_API_KEY`, `SUBSCRIPTION_ROUTER_ALERT_WEBHOOK`, `SUBSCRIPTION_ROUTER_ALERT_WEBHOOK_TOKEN`, `VERTEX_CLAUDE_PROJECT`, `VERTEX_GEMINI_PROJECT` and `VERTEX_REGION`. The value may be wrapped in single or double quotes, comments and blank lines are skipped, and every other line is ignored. Nothing from the file is printed. The script refuses to start, naming the file, if it is a symbolic link, is not owned by you, or can be accessed by group or others (`chmod 600` fixes the last). It also sets `umask 077`, so the SQLite database is created private.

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
| `local.subscription-model-gateway.token-sync` | `scripts/sync-claude-oauth-tokens.mjs` every 300 seconds | `~/Library/Logs/claude-oauth-token-sync.log` |

The bridge and agentgateway start at login and are restarted if they exit. The token sync runs at login and then every five minutes. It copies each Claude profile's OAuth token into `~/.config/agentgateway/claude-oauth-tokens.json` (mode 0600) for the subscription-router plugin, and has no server or port (see [native CLI gateway setup](docs/native-cli-gateway.md)). The repository holds them as `launchd/<label>.plist.template`, and `scripts/install-macos.sh` renders, installs and restarts them. The bridge agent runs `cli-openai-bridge/src/server.js` from this repository with `GEMINI_WEB_BIN` set to `gemini-web/gemini-web.sh` and `GROK_WEB_BIN` set to `grok-web/grok-web.sh`, so neither depends on what `~/.local/bin` links to.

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
#     claude-fable-5-2), then codex-astra, vertex-opus, OpenRouter and grok-web. high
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
    # BEGIN subscription-router
    # Enabled with AGW_PLUGIN_SO on Linux. Native macOS skips this block.
    plugins:
      - name: subscription-router
        plugin: '__PLUGIN_SO__'
        order: early
        config:
          # A body over the limit is not inspected, so it gets no OAuth token.
          maxBodyBytes: 33554432
          quotaStatusUrl: http://__BRIDGE_HOST__:18780/claude/profiles/status
          quotaTtlSeconds: 30
          quotaFile: __HOME__/.config/agentgateway/quota-state.json
          # Gate the whole tier only when both Claude profiles are exhausted.
          # Remove a mapping to keep non-Claude fallbacks available on that tier.
          modelProfiles:
            super-high: [primary, secondary]
            high: [primary, secondary]
            medium: [primary, secondary]
            low: [primary, secondary]
          alertStateFile: __HOME__/.config/agentgateway/alert-state.json
          alertWebhookUrlEnv: SUBSCRIPTION_ROUTER_ALERT_WEBHOOK
          alertCooldownSeconds: 0
          toolTierModels:
            super-high: tools-super-high
            high: tools-high
            medium: tools-medium
            low: tools-low
          oauthToolTierModels:
            super-high: oauth-tools-super-high
            high: oauth-tools-high
            medium: oauth-tools-medium
            low: oauth-tools-low
          # Native OAuth for the gw-claude-* accounts. scripts/sync-claude-oauth-tokens.mjs
          # keeps the token file current on the host.
          oauthTokensFile: __HOME__/.config/agentgateway/claude-oauth-tokens.json
          oauthProfiles:
            primary: x-agw-claude-primary-auth
            secondary: x-agw-claude-secondary-auth
          oauthTierOrder: [primary, secondary]
          oauthPinModels:
            pin-claude-primary: primary
            pin-claude-secondary: secondary
          oauthSecondaryTierModels:
            super-high: oauth-tools-secondary-super-high
            high: oauth-tools-secondary-high
            medium: oauth-tools-secondary-medium
            low: oauth-tools-secondary-low
    # END subscription-router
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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: claude-primary-fable
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-fable-5-2
        baseUrl: http://__BRIDGE_HOST__:18780/claude/primary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: claude-secondary-fable
      visibility: internal
      provider:
        custom:
          formats:
            - type: completions
      params:
        model: claude-fable-5-2
        baseUrl: http://__BRIDGE_HOST__:18780/claude/secondary/v1
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    # --- Anthropic native OAuth / API-key passthrough (tool-capable) -------
    # No apiKey is configured: agentgateway forwards the client's own Claude
    # OAuth token (Authorization: Bearer sk-ant-oat...) or Anthropic API key.
    - name: anthropic-oauth-fable
      visibility: internal
      provider: anthropic
      params:
        model: claude-fable-5-2
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: anthropic-oauth-opus
      visibility: internal
      provider: anthropic
      params:
        model: claude-opus-5-5
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: anthropic-oauth-sonnet
      visibility: internal
      provider: anthropic
      params:
        model: claude-sonnet-5-5
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: anthropic-oauth-haiku
      visibility: internal
      provider: anthropic
      params:
        model: claude-haiku-4-5
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    # --- Gateway-owned Claude accounts (native /v1/messages, tool-capable) -----
    # Direct to api.anthropic.com. The plugin puts each usable profile's token in an
    # internal header; requestTransformation turns this model's one into authorization.
    - name: gw-claude-primary-fable
      visibility: internal
      provider: anthropic
      params:
        model: claude-fable-5-2
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-primary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-primary-opus
      visibility: internal
      provider: anthropic
      params:
        model: claude-opus-5-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-primary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-primary-sonnet
      visibility: internal
      provider: anthropic
      params:
        model: claude-sonnet-5-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-primary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-primary-haiku
      visibility: internal
      provider: anthropic
      params:
        model: claude-haiku-4-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-primary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-secondary-fable
      visibility: internal
      provider: anthropic
      params:
        model: claude-fable-5-2
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-secondary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-secondary-opus
      visibility: internal
      provider: anthropic
      params:
        model: claude-opus-5-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-secondary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-secondary-sonnet
      visibility: internal
      provider: anthropic
      params:
        model: claude-sonnet-5-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-secondary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

    - name: gw-claude-secondary-haiku
      visibility: internal
      provider: anthropic
      params:
        model: claude-haiku-4-5
      requestTransformation:
        set:
          authorization: 'request.headers["x-agw-claude-secondary-auth"]'
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    # --- OpenRouter overflow (internal, after the CLIs and Vertex, before grok-web) --
    - name: or-high
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-opus-5.5
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: or-medium
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-sonnet-5.5
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    - name: or-low
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-sonnet-5.5
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    # OpenRouter steps of super-high: Claude Fable, then Gemini.
    - name: or-super-high-fable
      visibility: internal
      provider: openrouter
      params:
        model: anthropic/claude-fable-5.2
        apiKey: "$OPENROUTER_API_KEY"
      health:
        unhealthyExpression: "response.code == 429 || response.code >= 500"
        eviction:
          duration: 900s
          consecutiveFailures: 1
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

    # --- OpenRouter model requestable directly -----------------------------
    - name: image
      visibility: public
      provider: openrouter
      params:
        model: google/gemini-nano-banana-3
        apiKey: "$OPENROUTER_API_KEY"
      requestHeaders:
        remove: [x-agw-claude-primary-auth, x-agw-claude-secondary-auth]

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

    # Gateway accounts first, followed by optional Vertex and OpenRouter.
    # Explicit aliases keep even tool-free requests off the CLI bridge.
    - name: oauth-tools-super-high
      routing:
        failover:
          targets:
            - model: gw-claude-primary-fable
              priority: 0
            - model: gw-claude-secondary-fable
              priority: 1
            - model: vertex-opus
              priority: 2
            - model: or-super-high-fable
              priority: 3
            - model: or-super-high-gemini
              priority: 4

    - name: oauth-tools-high
      routing:
        failover:
          targets:
            - model: gw-claude-primary-opus
              priority: 0
            - model: gw-claude-secondary-opus
              priority: 1
            - model: vertex-opus
              priority: 2
            - model: or-high
              priority: 3

    - name: oauth-tools-medium
      routing:
        failover:
          targets:
            - model: gw-claude-primary-sonnet
              priority: 0
            - model: gw-claude-secondary-sonnet
              priority: 1
            - model: vertex-sonnet
              priority: 2
            - model: or-medium
              priority: 3

    - name: oauth-tools-low
      routing:
        failover:
          targets:
            - model: gw-claude-primary-haiku
              priority: 0
            - model: gw-claude-secondary-haiku
              priority: 1
            - model: vertex-haiku
              priority: 2
            - model: vertex-gemini-flash
              priority: 3
            - model: or-low
              priority: 4

    # The same chains without the primary account, used when it is unusable.
    - name: oauth-tools-secondary-super-high
      routing:
        failover:
          targets:
            - model: gw-claude-secondary-fable
              priority: 0
            - model: vertex-opus
              priority: 1
            - model: or-super-high-fable
              priority: 2
            - model: or-super-high-gemini
              priority: 3

    - name: oauth-tools-secondary-high
      routing:
        failover:
          targets:
            - model: gw-claude-secondary-opus
              priority: 0
            - model: vertex-opus
              priority: 1
            - model: or-high
              priority: 2

    - name: oauth-tools-secondary-medium
      routing:
        failover:
          targets:
            - model: gw-claude-secondary-sonnet
              priority: 0
            - model: vertex-sonnet
              priority: 1
            - model: or-medium
              priority: 2

    - name: oauth-tools-secondary-low
      routing:
        failover:
          targets:
            - model: gw-claude-secondary-haiku
              priority: 0
            - model: vertex-haiku
              priority: 1
            - model: vertex-gemini-flash
              priority: 2
            - model: or-low
              priority: 3

    # Pins use one account and answer 503 when it is unusable.
    - name: pin-claude-primary
      routing:
        failover:
          targets:
            - model: gw-claude-primary-sonnet
              priority: 0

    - name: pin-claude-secondary
      routing:
        failover:
          targets:
            - model: gw-claude-secondary-sonnet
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

The `cli` gateway on `127.0.0.1:18790` also serves the Anthropic Messages API: `POST /v1/messages` (plain or streaming) and `POST /v1/messages/count_tokens`. agentgateway translates the Anthropic request and response shape for each backend, so the same tiers serve Claude Code and other Anthropic clients.

The subscription-router plugin handles `/v1/messages` (query strings such as `?beta=true` included) as well as `/v1/chat/completions` and `/v1/responses`. It maps the model names Claude Code sends to tiers:

| Requested model | Tier |
| --- | --- |
| `haiku`, `claude-haiku-*` | `low` |
| `sonnet`, `claude-sonnet-*` | `medium` |
| `opus`, `claude-opus-*` | `high` |
| `fable`, `claude-fable-*` | `super-high` |
| `auto` | chosen from `X-Task-Kind` and the prompt, as for other clients |

A context suffix in square brackets, such as `fable[1m]`, is ignored when matching. Extra names can be added with the plugin's `modelAliases` setting.

The plugin can route tool requests to `oauth-tools-<tier>` when it recognizes Anthropic client auth, or to `tools-<tier>` otherwise. Ordinary tier aliases without tools can reach the text-only bridge. Unrecognized model names pass through unchanged.

### Claude Code setup

Use [native CLI gateway setup](docs/native-cli-gateway.md) for Claude Code, OpenCode and Codex. Select `oauth-tools-medium` explicitly for Claude Code so even a request with no tools stays on the API path. The gateway tries the primary account, the secondary account, then configured API fallbacks. The subscription-router plugin replaces client authentication with the account tokens that the host token sync timer keeps current. The older `anthropic-oauth-*` passthrough models are outside this chain.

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
(cd plugins/subscription-router && cargo test && cargo clippy --all-targets -- -D warnings)
node --test cli-openai-bridge/test/*.test.js
node --test gemini-web/test/*.test.js
node --test grok-web/test/*.test.js
python3 -m unittest discover -s scripts -p 'test_*.py'
```

No test suite calls the real CLIs or a real browser session, and none needs port 18780 to be free.

## Smoke test

`scripts/smoke-test.sh` checks the running stack end to end and prints one `PASS` or `FAIL` line per check: each backend through the bridge (`gemini-carbon`, `gemini-neon`, `gemini-hydrogen`, `claude-opus`, `claude-sonnet`, `codex-astra`, `grok-web-expert`, `grok-web-fast`), `claude-opus` and `claude-sonnet` on the `primary` and `secondary` Claude profiles (a profile that is not configured or is closed by its usage gate is reported as `SKIP`), the profile status endpoint, the tiers `high`, `medium` and `low` and the `grok` alias through the gateway (for `grok` it reports which backend model answered), streaming on `low`, the UI and the model list (which must include `super-high`, no prompt is sent to `super-high`, so the smoke test does not use the Claude Fable allowance). For the gateway and the UI it tries Tailscale first: `SMOKE_TAILSCALE_GATEWAY_URL` and `SMOKE_TAILSCALE_UI_URL` if set, otherwise `https://<this machine's tailnet name>:8448` and `:8449`, taken from `tailscale status --json` when the `tailscale` CLI is installed. Without a Tailscale URL, or when it cannot be reached, it uses `127.0.0.1:18790` and `127.0.0.1:18791`. `GATEWAY_URL` and `UI_URL` override all of this. It exits non-zero if any check fails. It sends real prompts, so it uses a little subscription quota.
