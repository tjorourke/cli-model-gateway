# Native CLI gateway: claude, opencode and codex through one endpoint

This guide makes stock Solo Enterprise for agentgateway the single front door for coding CLIs, with no custom plugin. Claude Code keeps its own subscription login and sends it through the gateway. opencode and codex ask for tool-capable tiers that the gateway serves from Vertex AI or OpenRouter. Other clients, such as kagent or a bot, use the failover tiers and the `auto` model, which reach the subscription CLIs through `cli-openai-bridge`.

| CLI | Protocol it speaks | Model it asks for | Where it is served |
| --- | --- | --- | --- |
| Claude Code | Anthropic Messages, `POST /v1/messages` | its own model names, `oauth-tools-<tier>` or `claude-auto` | `api.anthropic.com` with the client's own login, then Vertex AI, then OpenRouter |
| opencode | OpenAI chat completions, `POST /v1/chat/completions` | `tools-<tier>` | Vertex AI, then OpenRouter, then the CLI bridge |
| codex | OpenAI Responses, `POST /v1/responses` | `responses-<tier>` | OpenRouter |
| kagent, bots, other OpenAI clients | OpenAI chat completions | `auto`, `low`, `medium`, `high`, `super-high` | the failover tiers through `cli-openai-bridge`, then Vertex AI, OpenRouter and grok-web |

## How it works

```
claude    --> /v1/messages         --> claude-sonnet-* / oauth-tools-medium / claude-auto
                                       |-- anthropic-oauth-*  --> api.anthropic.com (client's own OAuth token)
                                       |-- vertex-*           (translated by agentgateway, on 429 or 5xx)
                                       `-- or-*               (translated by agentgateway, on 429 or 5xx)
opencode  --> /v1/chat/completions --> tools-medium  --> vertex-*, or-*, bridge
codex     --> /v1/responses        --> responses-medium --> or-*
kagent    --> /v1/chat/completions --> auto --> gemini-hydrogen / gemini-neon / claude-primary-opus (bridge)
```

- **Claude Code sends its own login.** The `anthropic-oauth-*` models and the `claude-haiku-*`, `claude-sonnet-*`, `claude-opus-*` and `claude-fable-*` wildcard models are `provider: anthropic` models with no `apiKey`. agentgateway forwards the client's `Authorization` header, so the Claude subscription login of the account in Claude Code's config directory reaches `api.anthropic.com`. The gateway stores no Claude token.
- **Failover is agentgateway's own.** A 429 or 5xx evicts a target and the retry policy moves the request to the next priority. The `oauth-tools-<tier>` chains start at `anthropic-oauth-<model>` and continue with Vertex AI and OpenRouter when they are configured.
- **Account choice stays on the client.** Each laptop runs Claude Code with the account it is signed in to. `agent-launcher` tries the signed-in Claude profiles in turn, most headroom first, and moves to codex or opencode when every Claude profile fails.
- **Adaptive routing.** `auto` and `claude-auto` use the adaptive routing (`routing.auto`) from Solo Enterprise for agentgateway PR #9787, which picks a model from the list by how hard the prompt is and keeps a session on the same model. `auto` moves between `gemini-hydrogen`, `gemini-neon` and `claude-primary-opus`, which are served by the bridge. `claude-auto` moves between `anthropic-oauth-haiku`, `anthropic-oauth-sonnet` and `anthropic-oauth-opus`.

## Components

1. Stock Solo Enterprise for agentgateway, with the models and virtual models in `agentgateway/agentgateway.yaml`. No plugin is built or loaded.
2. `cli-openai-bridge` (port 18780) for the subscription CLIs, used by the failover tiers and by `auto`.
3. `scripts/agent-launcher` on each client machine, with `scripts/agent-loop` kept as a symlink to it. See [agent-launcher](agent-launcher.md).

For a new installation, deploy the gateway as in [setup](setup.md). An existing deployment with private overlays must keep its tracing, policy and Compose overrides. Back it up and validate the combined render before reloading. The stock deployment script replaces the runtime YAML.

## Client configuration

Replace `<gateway-url>` with the HTTPS address of the gateway, for example your Tailscale address on port 8448.

### Claude Code

Set the base URL and leave the credentials to Claude Code's own login:

```sh
export ANTHROPIC_BASE_URL="<gateway-url>"
unset ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY
claude
```

or in `~/.claude/settings.json`:

```json
{ "env": { "ANTHROPIC_BASE_URL": "<gateway-url>" } }
```

Do not set `ANTHROPIC_AUTH_TOKEN` to a placeholder. The passthrough models forward it to Anthropic, which answers 401, and a 401 is not retried. Do not pin `oauth-tools-*` names in `ANTHROPIC_DEFAULT_*_MODEL`, because Claude Code sends native model IDs that the wildcard models already pass through. `agent-launcher` sets this environment for every claude launch.

| Model | Served by |
| --- | --- |
| `claude-sonnet-*`, `claude-opus-*`, `claude-haiku-*`, `claude-fable-*` | `api.anthropic.com`, with the client's own login |
| `oauth-tools-low`, `oauth-tools-medium`, `oauth-tools-high`, `oauth-tools-super-high` | the matching `anthropic-oauth-*` model, then Vertex AI, then OpenRouter |
| `claude-auto` | adaptive routing over `anthropic-oauth-haiku`, `anthropic-oauth-sonnet` and `anthropic-oauth-opus` |
| `pin-claude-passthrough` | `anthropic-oauth-sonnet` only, no fallback |
| `pin-gcp` | Claude on Vertex AI |
| `pin-gcp-gemini` | Gemini on Vertex AI, translated from Messages |
| `pin-or` | Claude on OpenRouter |

Claude Code prints a warning for a model name it does not know, such as `claude-auto`, and sends a few probe requests first. The turn still completes. `agent-launcher` with a native model ID avoids the warning.

### opencode

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "agentgateway/tools-medium",
  "small_model": "agentgateway/tools-medium",
  "provider": {
    "agentgateway": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "agentgateway",
      "options": { "baseURL": "<gateway-url>/v1", "apiKey": "gateway" },
      "models": { "tools-high": {}, "tools-medium": {}, "tools-low": {}, "auto": {} }
    }
  }
}
```

```sh
opencode run -m agentgateway/tools-medium "list the files and read README.md"
```

Use the explicit tool aliases for OpenCode. The final bridge target is text only, so verify a real tool result and the provider before a demo.

### codex

```sh
export AGW_KEY=gateway
codex exec \
  -c model_provider=agw \
  -c 'model_providers.agw={name="agw",base_url="<gateway-url>/v1",env_key="AGW_KEY",wire_api="responses"}' \
  -m responses-medium "run ls and list the files"
```

Or the same in `~/.codex/config.toml`:

```toml
model_provider = "agw"
model = "responses-medium"

[model_providers.agw]
name = "agw"
base_url = "<gateway-url>/v1"
env_key = "AGW_KEY"
wire_api = "responses"
```

Use `responses-super-high`, `responses-high`, `responses-medium` or `responses-low`. Codex only speaks streaming Responses, and agentgateway cannot yet translate that to Vertex AI or to the text-only CLI bridge. A plain tier name such as `medium` fails with `unsupported conversion: streaming Responses to provider gcp.vertex_ai`.

## Verify

```sh
# Which backend served a request: the gateway log line carries it.
docker logs --since 2m subscription-model-gateway-agentgateway-1 2>&1 | grep -E 'v1/(messages|chat/completions|responses)' \
  | grep -o 'endpoint=[^ ]*\|http.status=[0-9]*\|gen_ai.provider.name=[^ ]*\|gen_ai.request.model=[^ ]*\|agw.ai.original_model=[^ ]*'
```

`endpoint=api.anthropic.com:443` with `gen_ai.provider.name=anthropic` means Anthropic served the request with the client's own login. `agw.ai.original_model` is the model or tier that was requested.

## Observe

- **Enterprise UI**: `<ui-url>/ui/` (Analytics and Logs, plus the Routing and Savings pages in the PR #9787 build). Filter by model, provider or user agent (`claude-cli`, `opencode`, `codex_exec`).
- **Prometheus**: `curl -s localhost:15020/metrics | grep agentgateway_gen_ai_client_token_usage_sum`, labelled by `gen_ai_system` (provider), model and token type. `agentgateway_gen_ai_client_cost_usd_total` has the cost.
- **Request log database**: `sqlite3 ~/.config/agentgateway/data.db "select started_at, http_status, gen_ai_provider_name, gen_ai_request_model, input_tokens, output_tokens, user_agent_name from request_logs order by started_at desc limit 20"`.
- **Traces** (when the optional tracing stack is configured): Jaeger at `http://localhost:16686`, service `agentgateway`. Span tags include `agw.ai.original_model`, `gen_ai.provider.name`, `gen_ai.request.model` and the token counts.

## Limits

- `routing.auto` currently has to target concrete `llm.models` entries. In PR #9787 a target that is itself a virtual model, such as a failover tier, fails validation with `virtual model target <name> does not match any llm.models entry`. So `auto` and `claude-auto` choose between single models and do not fail over on their own. Ask for `low`, `medium`, `high` or `oauth-tools-<tier>` when you want failover.
- Anthropic accepts subscription tokens on requests that come from Claude Code. A hand-built request, or a request translated from another client, can be refused. Keep clients that are not Claude Code on `auto`, the failover tiers, `tools-*` or `responses-*`.
- The gateway does not check who is calling it. Anyone who can reach it can send requests, and for the passthrough models each caller needs its own Anthropic credential. Keep the listener on a private network or add an authentication policy in front of it.
- `auto` and `claude-auto` need a Solo Enterprise for agentgateway build that includes `routing.auto` (PR #9787). The released v2026.12.2 build may not have it.

## Repeatable checks on the gateway host

`scripts/verify-native-cli.py` reads recent Enterprise request metadata. With `--live` it sends billable requests through the local CLIs and curl probes and checks the answer, provider, token counts and traces.

```sh
python3 scripts/verify-native-cli.py --minutes 30
GATEWAY_URL="https://<gateway-host>:8448" python3 scripts/verify-native-cli.py --live
```

The verifier was written for the earlier gateway-owned account setup. Its checks for account pins and the router tier header describe that setup, so treat its `--live` result as a guide and check the gateway logs as well.
