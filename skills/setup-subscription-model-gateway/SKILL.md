---
name: setup-subscription-model-gateway
description: Set up subscription-model-gateway on macOS, which serves Claude, Codex, Gemini and Grok subscriptions through one OpenAI-compatible endpoint behind agentgateway. Use when the user asks to install, configure, verify or repair the gateway, or to wire a client to it.
---

# Set up subscription-model-gateway

Follow `docs/setup.md` in the repository for the exact commands. This skill adds the checks, the questions and the order of work.

## Safety rules

- Never print, log or commit secrets. That covers the licence key, `OPENROUTER_API_KEY`, the alert webhook token and any Vertex token file. Do not `cat` `~/.config/agentgateway/env`. To check it, test for the file and its mode only.
- Keep `~/.config/agentgateway/env` at mode 0600 and owned by the user. Never put a key in a YAML file in the repository.
- Ask before installing software (Node.js, OrbStack, the agentgateway binary, CLIs) and before any launchd change (`install-macos.sh`, `launchctl bootout`, `launchctl disable`, deleting a plist).
- Do not run `scripts/smoke-test.sh` without telling the user that it sends real prompts and uses a little subscription quota.
- Sign-in steps open a browser and need the user. Tell them what to do and wait. Do not try to complete a login for them.

## Check the prerequisites

```sh
sw_vers -productVersion
node --version                      # 20 or later
git --version
ls -d "/Applications/Google Chrome.app"
command -v claude codex gemini-web grok-web
ls -l ~/.agentgateway/bin/agentgateway
ls -l ~/.config/agentgateway/env    # mode should be -rw-------
command -v docker orbctl            # only for the OrbStack option
launchctl list | grep subscription-model-gateway
lsof -nP -iTCP:18780 -iTCP:18790 -iTCP:18791 -iTCP:18792 -sTCP:LISTEN
```

Report what is missing and what is already in place. Skip steps that are already done.

## Questions to ask

1. Native macOS, or OrbStack? Native is simpler but does not load the subscription-router plugin, so there is no `auto` tier. OrbStack runs the plugin (automatic tier choice, quota gating, login alerts).
2. Do you have an OpenRouter key and want it as a paid fallback? If not, leave `OPENROUTER_API_KEY` out.
3. Do you have a second Claude account to add? If yes, create `claude-profiles.json` and sign in with `CLAUDE_CONFIG_DIR=~/.claude-secondary claude`.
4. Vertex AI: not at all, direct with Application Default Credentials, or through a corporate gateway?
5. Which clients should be wired: Claude Code, OpenCode, the MCP hub, or something that calls the OpenAI API directly?

## Workflow

Work through `docs/setup.md` in order and stop at the first failure.

1. Clone `https://github.com/tjorourke/subscription-model-gateway.git` and work from its root.
2. Install and sign in to `claude`, `codex`, `gemini-web` and `grok-web` (setup step 3).
3. Confirm the agentgateway binary is at `~/.agentgateway/bin/agentgateway`. The user supplies the binary and the licence key.
4. Create `~/.config/agentgateway/env` from `env.example` with `umask 077`, then `chmod 600`. Ask the user to fill in the licence key themselves.
5. Add `claude-profiles.json` and the Vertex settings if the answers above call for them.
6. Run `scripts/install-macos.sh`. For OrbStack, then stop and disable the native gateway agent and run `scripts/deploy-orbstack.sh`.
7. Wire the chosen clients (setup step 10).
8. Verify (below).

## Verify

```sh
launchctl list | grep subscription-model-gateway        # a PID in column 1 means running
curl -s http://127.0.0.1:18790/v1/models                # lists low, medium, high, super-high, grok
curl -s http://127.0.0.1:18790/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"low","messages":[{"role":"user","content":"Reply with OK"}]}'
scripts/smoke-test.sh                                   # PASS, FAIL or SKIP per check
```

For OrbStack the gateway runs in a container, so use `docker ps` and `docker logs` instead of the gateway LaunchAgent. The bridge is always a LaunchAgent.

If a check fails, read the logs before changing anything: `~/Library/Logs/cli-openai-bridge.log` and `~/Library/Logs/agentgateway-cli.log`. The troubleshooting list at the end of `docs/setup.md` covers busy ports, a missing binary or licence key, signed-out CLIs and 503 from a Claude profile.

## Optional: Vertex AI through a corporate gateway

Use this only when the user says Vertex AI sits behind an internal gateway that accepts the signed-in user's Google ID token. Read `docs/vertex-corporate-gateway.md` and follow it:

- Set `params.baseUrl` and `auth.key.file` on each `vertex-*` model in a copy of the config, and point `AGENTGATEWAY_CONFIG` at the copy.
- Install the launchd job that runs `gcloud auth print-identity-token` and writes the token file atomically.
- Do not use `auth.gcp.type: idToken` with user credentials. The audience is ignored for them, so a gateway that checks the audience rejects the token.

Ask for the gateway URL and the organisation header, if any. Never ask the user to paste a token.

## Finish

Summarise what was installed, which clients were wired, the smoke test result and anything left for the user to do, such as a sign-in. Do not commit or push unless the user asks.
