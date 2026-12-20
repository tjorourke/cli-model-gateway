# Setup guide for macOS

This guide takes a new user from a clean Mac to a working gateway on `http://127.0.0.1:18790/v1`. Steps marked optional can be skipped. See the [README](../README.md) for how the pieces fit together.

## 1. Prerequisites

- macOS.
- Node.js 20 or later.
- Google Chrome, which `gemini-web` and `grok-web` drive.
- git.
- Optional: OrbStack (or Docker) if you want the subscription-router plugin. The plugin Dockerfile builds it with Buildx, so a local Rust toolchain is not needed unless you want to run the plugin tests.

```sh
sw_vers -productVersion
node --version
git --version
ls -d "/Applications/Google Chrome.app"
```

## 2. Clone the repository

```sh
git clone https://github.com/tjorourke/subscription-model-gateway.git
cd subscription-model-gateway
```

The checkout can live anywhere. The LaunchAgents run the code in the checkout that you run the installer from, so do not move it afterwards without running the installer again.

## 3. Install and sign in to the CLIs

Install the `claude` and `codex` CLIs by following their own instructions, then sign in once with each.

```sh
claude          # sign in when prompted, then exit
codex login
```

Install `gemini-web` and `grok-web`. The launchers are linked, not copied.

```sh
(cd gemini-web && npm ci --omit=dev)
(cd grok-web && npm ci --omit=dev)
mkdir -p ~/.local/bin
ln -sf "$PWD/gemini-web/gemini-web.sh" ~/.local/bin/gemini-web
ln -sf "$PWD/grok-web/grok-web.sh" ~/.local/bin/grok-web
gemini-web login
grok-web login
```

Each login opens Chrome. Sign in, clear any Cloudflare check on grok.com, then press Enter in the terminal. If `gemini-web` is not found, add `~/.local/bin` to your `PATH`.

## 4. Install the agentgateway binary

Install the Solo Enterprise for agentgateway binary to `~/.agentgateway/bin/agentgateway`, following the `setup/install/binary` page of the standalone agentgateway documentation. You also need a licence key.

```sh
ls -l ~/.agentgateway/bin/agentgateway
```

## 5. Create the env file

The env file holds secrets, so it stays outside the repository and must have mode 0600.

```sh
(
  umask 077
  mkdir -p ~/.config/agentgateway
  cp env.example ~/.config/agentgateway/env
)
chmod 600 ~/.config/agentgateway/env
```

Edit `~/.config/agentgateway/env` and set `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY`. Set `OPENROUTER_API_KEY` if you want OpenRouter as a paid fallback, or delete that line. Without a key the gateway uses `agentgateway.no-openrouter.yaml` and never sends anything to OpenRouter.

## 6. Add a second Claude account (optional)

```sh
cp claude-profiles.example.json ~/.config/agentgateway/claude-profiles.json
CLAUDE_CONFIG_DIR=~/.claude-secondary claude
```

Sign in to the second account in the second command. The `secondary` profile in the sample stops at 85 percent usage (`maxUsagePct`) and when it reports overage use (`blockOverage`). Edit the file to change the caps. Without this file, only the `primary` profile exists and the tiers skip `secondary`.

## 7. Add Vertex AI (optional)

For direct Vertex AI access, set the project in the env file and sign in with Application Default Credentials.

```sh
gcloud auth application-default login
```

In `~/.config/agentgateway/env`, uncomment and set `VERTEX_CLAUDE_PROJECT` and `VERTEX_GEMINI_PROJECT`. `VERTEX_REGION` defaults to `global`. If Vertex is behind a corporate gateway, see [vertex-corporate-gateway.md](vertex-corporate-gateway.md) instead.

## 8. Choose how to run the gateway

### Option A: native macOS

The native gateway does not load the subscription-router plugin, because macOS library validation refuses an unsigned library. Tiers must be requested by name (`low`, `medium`, `high`, `super-high`) and `auto` is not available.

```sh
scripts/install-macos.sh
```

The script checks Node.js and the binary, renders both LaunchAgents for this checkout, installs them in `~/Library/LaunchAgents` and starts them. Run it again after every `git pull`.

### Option B: OrbStack with the plugin

Run step 8A first so the bridge LaunchAgent exists. Start OrbStack, then stop the native gateway, because both use the same ports and database.

```sh
gateway="gui/$(id -u)/local.subscription-model-gateway.agentgateway"
launchctl bootout "$gateway"
launchctl disable "$gateway"
docker context use orbstack
scripts/deploy-orbstack.sh
```

The script renders the container config, builds the plugin, validates the config and starts the container. It ends with `agentgateway is ready on http://127.0.0.1:18790`. Run it again after changing the config, the plugin or the env file. To go back to native, stop the container, run `launchctl enable "$gateway"` and rerun `scripts/install-macos.sh`.

## 9. Check that it is running

```sh
launchctl list | grep subscription-model-gateway
curl -s http://127.0.0.1:18790/v1/models
curl -s http://127.0.0.1:18780/claude/profiles/status
```

A LaunchAgent that is running shows a PID in the first column. Logs are in `~/Library/Logs/cli-openai-bridge.log` and `~/Library/Logs/agentgateway-cli.log`. For the container, run `docker ps` and then `docker logs <container name>`.

Send a prompt:

```sh
curl -s http://127.0.0.1:18790/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"low","messages":[{"role":"user","content":"Reply with OK"}]}'
```

## 10. Connect your clients

### Claude Code

Add this to `~/.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:18790"
  }
}
```

Leave the `ANTHROPIC_DEFAULT_*_MODEL` variables unset. Use `/model` to switch tiers: `haiku` is `low`, `sonnet` is `medium`, `opus` is `high` and `fable` is `super-high`.

### OpenCode

Add a provider to your OpenCode config (`~/.config/opencode/opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "subscription-gateway": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Subscription gateway",
      "options": { "baseURL": "http://127.0.0.1:18790/v1" },
      "models": {
        "auto": { "name": "auto" },
        "low": { "name": "low" },
        "medium": { "name": "medium" },
        "high": { "name": "high" },
        "super-high": { "name": "super-high" }
      }
    }
  }
}
```

The `auto` model needs the plugin, so use Option B for it. The gateway also serves `POST /v1/responses` for clients that use the Responses API.

### MCP hub (optional)

The hub is enabled when `~/.config/agentgateway/mcp-targets.yaml` exists or `MCP_TARGET_URL` is set in the env file. See "MCP gateway" in the README, then:

```sh
claude mcp add --transport http --scope user agentgateway http://127.0.0.1:18792/mcp
claude mcp list
```

## 11. Run the smoke test

```sh
scripts/smoke-test.sh
```

It prints one `PASS`, `FAIL` or `SKIP` line per check and exits non-zero if a check fails. It sends real prompts, so it uses a little subscription quota. A closed or unconfigured Claude profile is reported as `SKIP`.

## 12. Update

```sh
git pull
scripts/install-macos.sh      # native
scripts/deploy-orbstack.sh    # OrbStack
```

## 13. Stop and uninstall

Stop an agent for now:

```sh
launchctl bootout "gui/$(id -u)/local.subscription-model-gateway.agentgateway"
launchctl bootout "gui/$(id -u)/local.subscription-model-gateway.bridge"
```

Both restart at your next login. To remove them for good, boot them out as above and delete the two files `~/Library/LaunchAgents/local.subscription-model-gateway.agentgateway.plist` and `~/Library/LaunchAgents/local.subscription-model-gateway.bridge.plist`. Your config in `~/.config/agentgateway` and the CLI logins are not touched. Delete them yourself if you want them gone. Stop the OrbStack container with `docker stop <container name>`.

## Troubleshooting

- **Port already in use.** Check `lsof -nP -iTCP:18780 -iTCP:18790 -iTCP:18791 -iTCP:18792 -sTCP:LISTEN`. The native and OrbStack gateways cannot run together. Stop one of them (step 8B).
- **`Solo Enterprise for agentgateway binary not found`.** The installer expects `~/.agentgateway/bin/agentgateway` to be executable (step 4).
- **Gateway exits at start, licence key missing.** Check that `ENTERPRISE_AGENTGATEWAY_LICENSE_KEY` is set in `~/.config/agentgateway/env`.
- **The run script refuses the env file.** It must be a regular file that you own, with no group or other access. Run `chmod 600 ~/.config/agentgateway/env`.
- **A CLI is signed out.** Sign in again on the Mac: `claude`, `codex login`, `gemini-web login` or `grok-web login`. `grok-web status` shows its state.
- **503 for a Claude profile.** The profile is not configured, has reached its `maxUsagePct`, or has no fresh usage reading. The request moves to the next target. Check `curl -s http://127.0.0.1:18780/claude/profiles/status`.
- **Node.js not found by the installer.** Set `NODE_BIN` to the absolute path of `node` and rerun it.
- **Logs.** `~/Library/Logs/cli-openai-bridge.log`, `~/Library/Logs/agentgateway-cli.log`, and `docker logs` for the container.
