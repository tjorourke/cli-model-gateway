# Native CLI gateway: claude, opencode and codex through one endpoint

This guide makes agentgateway the single front door for coding CLIs. The CLIs talk their own native protocol to the gateway, and the gateway decides which Claude account, which provider and which model serves each request. Laptops need one base URL and a placeholder key. They do not need a Claude login, and they do not juggle one config directory per Claude account.

| CLI | Protocol it speaks | Gateway route | Where it is served |
| --- | --- | --- | --- |
| Claude Code | Anthropic Messages, `POST /v1/messages` | `oauth-tools-<tier>` | Claude account 1, then Claude account 2, then Vertex AI, then OpenRouter |
| opencode | OpenAI chat completions, `POST /v1/chat/completions` | `tools-<tier>` | Vertex AI, then OpenRouter, then the CLI bridge |
| codex | OpenAI Responses, `POST /v1/responses` | `responses-<tier>` | OpenRouter |

## How it works

```
claude --> /v1/messages --> subscription-router plugin --> oauth-tools-medium
                            (adds the account tokens)        |-- priority 0 gw-claude-primary-*   --> api.anthropic.com
                                                             |-- priority 1 gw-claude-secondary-* --> api.anthropic.com
                                                             |-- priority 2 vertex-*   (translated by agentgateway)
                                                             `-- priority 3 or-*       (translated by agentgateway)
opencode --> /v1/chat/completions --> tools-medium  --> vertex-*, or-*, bridge
codex    --> /v1/responses        --> responses-medium --> or-*

host timer: sync-claude-oauth-tokens.mjs --> ~/.config/agentgateway/claude-oauth-tokens.json (read by the plugin)
```

- **Account selection is a priority group.** The `gw-claude-primary-*` and `gw-claude-secondary-*` models are `provider: anthropic` models that go straight to `api.anthropic.com`. Failover is agentgateway's own: a 429 or 5xx evicts the target for 900 seconds and the retry policy moves to the next priority, so the second account serves while the first is rate limited, and Vertex AI and OpenRouter serve when both are.
- **A host timer copies the credentials.** `scripts/sync-claude-oauth-tokens.mjs` runs every five minutes from launchd. It reads each profile's OAuth token from where Claude Code keeps it (the macOS keychain or `<configDir>/.credentials.json`) and writes them to `~/.config/agentgateway/claude-oauth-tokens.json` with mode 0600. When a token is missing or expires within 15 minutes, it asks the CLI for a zero-token usage reading first, which makes the CLI refresh it. It has no HTTP server and opens no port, and it logs only profile names, whether a token is present and the seconds to expiry.
- **The plugin adds the tokens.** For an `oauth-tools-*` tier or a `pin-claude-*` model, the subscription-router plugin drops the client's `Authorization` and `x-api-key`, adds the `oauth-2025-04-20` beta flag and a default `anthropic-version`, and puts each usable profile's token in an internal header (`x-agw-claude-primary-auth`, `x-agw-claude-secondary-auth`). Each `gw-claude-*` model turns its own profile's header into `authorization` with `requestTransformation` and removes both. Every other model removes them with `requestHeaders.remove`, so a token never reaches Vertex AI, OpenRouter or the bridge. The plugin also removes these headers from every incoming request, so a client cannot supply its own.
- **Usable means valid, unexpired and open.** A profile is usable when its token starts with `sk-ant-oat`, does not expire within 30 seconds, and, for a profile with a usage limit (`maxUsagePct`), the bridge's usage gate reports it open. When the gate reading is missing or older than four quota intervals, a limited profile counts as closed. When the primary account is unusable, the plugin moves the request to `oauth-tools-secondary-<tier>`, the same chain without the primary account. When neither is usable, it moves the request to the `tools-<tier>` chain. A `pin-claude-*` model answers 503 with an Anthropic-style error instead.
- **Loop prevention.** Only the usage check goes to the bridge. Inference goes directly to Anthropic. Keep gateway client settings off the bridge host and out of both host Claude profiles.
- **Translation is native.** Use Messages with a Vertex pin to exercise translation. Streaming Responses uses a separate OpenRouter chain.
- **The subscription-router plugin picks the tier.** It maps Claude Code's model names (`haiku`, `sonnet`, `opus`, `fable`) to `low`, `medium`, `high` and `super-high`, and sends tool-bearing requests to the tool-capable chains. With tools, the plugin checks for Anthropic authentication to choose between the two tool chains. Without tools these aliases may reach the bridge. Use explicit virtual models for the three clients below.

## Components

1. The gateway in a container with the subscription-router plugin (`AGW_PLUGIN_SO`), with the models and virtual models in `agentgateway/agentgateway.yaml`. Native macOS runs skip the plugin, so the `gw-claude-*` models get no token there and answer 401.
2. The token sync timer, `launchd/local.subscription-model-gateway.token-sync.plist.template`, which `scripts/install-macos.sh` installs alongside the other agents.
3. `cli-openai-bridge` (port 18780) for the subscription CLIs and for the usage gate that the plugin consults.
4. `~/.config/agentgateway/claude-profiles.json`, shared by the bridge and the token sync. `primary` is tried first and `secondary` second:

```json
{
  "profiles": [
    { "name": "primary", "configDir": "~/.claude-personal" },
    { "name": "secondary", "configDir": "~/.claude-work", "maxUsagePct": 95, "blockOverage": true, "pollIntervalSec": 600 }
  ]
}
```

Log in to each account once on the gateway host, with `CLAUDE_CONFIG_DIR=<configDir> claude`. Then run the sync once by hand and check its status lines:

```sh
node scripts/sync-claude-oauth-tokens.mjs   # profile=<name> hasToken=true expiresInSec=<n> refreshed=<bool>. No tokens.
```

The plugin reads the file again whenever its modification time or size changes. A missing file means no tokens. A file that cannot be parsed is ignored, and the plugin keeps the tokens it read last.

For a new installation, deploy the gateway as in [setup](setup.md). An existing deployment with private overlays must preserve its tracing, policy and Compose overrides. Back it up and validate the combined render before reloading. The stock deployment script replaces the runtime YAML. A private overlay that adds `requestHeaders` to a model must keep the `remove` list for the internal headers.

## Client configuration

Replace `<gateway-url>` with the HTTPS address of the gateway, for example your Tailscale address on port 8448.

### Claude Code

```sh
export ANTHROPIC_BASE_URL="<gateway-url>"
export ANTHROPIC_MODEL=oauth-tools-medium
export ANTHROPIC_DEFAULT_HAIKU_MODEL=oauth-tools-low
export ANTHROPIC_DEFAULT_SONNET_MODEL=oauth-tools-medium
export ANTHROPIC_DEFAULT_OPUS_MODEL=oauth-tools-high
export CLAUDE_CODE_SUBAGENT_MODEL=oauth-tools-medium
export ANTHROPIC_AUTH_TOKEN=gateway
claude --model oauth-tools-medium
```

or in `~/.claude/settings.json`:

```json
{ "model": "oauth-tools-medium", "env": { "ANTHROPIC_BASE_URL": "<gateway-url>", "ANTHROPIC_AUTH_TOKEN": "gateway" } }
```

Choose an explicit virtual model so requests without tools also stay on API backends. The gateway host supplies upstream credentials. The placeholder grants no access control.

| `--model` | Served by |
| --- | --- |
| `oauth-tools-low`, `oauth-tools-medium`, `oauth-tools-high`, `oauth-tools-super-high` | Claude account 1, then account 2, then Vertex AI, then OpenRouter |
| `pin-claude-primary`, `pin-claude-secondary` | exactly one Claude account, with no fallback |
| `pin-gcp` | Claude on Vertex AI |
| `pin-gcp-gemini` | Gemini on Vertex AI, translated from Messages |
| `pin-or` | Claude on OpenRouter |

Diagnostic pins have no fallback. The renderer omits pins for providers that are disabled. Verify the provider and returned model in Enterprise Logs.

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
      "models": { "tools-high": {}, "tools-medium": {}, "tools-low": {} }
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

`endpoint=api.anthropic.com:443` with `gen_ai.provider.name=anthropic` means a gateway-owned Claude account served it. `agw.ai.original_model` is the tier or pin that was requested.

## Observe

- **Enterprise UI**: `<ui-url>/ui/` (Analytics and Logs). Filter by model, provider or user agent (`claude-cli`, `opencode`, `codex_exec`).
- **Prometheus**: `curl -s localhost:15020/metrics | grep agentgateway_gen_ai_client_token_usage_sum`, labelled by `gen_ai_system` (provider), model and token type. `agentgateway_gen_ai_client_cost_usd_total` has the cost.
- **Request log database**: `sqlite3 ~/.config/agentgateway/data.db "select started_at, http_status, gen_ai_provider_name, gen_ai_request_model, input_tokens, output_tokens, user_agent_name from request_logs order by started_at desc limit 20"`.
- **Traces** (when the optional tracing stack is configured): Jaeger at `http://localhost:16686`, service `agentgateway`. Span tags include `agw.ai.original_model`, `gen_ai.provider.name`, `gen_ai.request.model` and the token counts.

## Limits

- Anthropic accepts subscription tokens on requests that come from Claude Code. A hand-built request, or a request translated from opencode or codex, can get a 429 on Sonnet and Opus. The gateway then fails over to Vertex AI and OpenRouter, but a 429 evicts the Claude target for 900 seconds, so keep non-Claude-Code clients on the `tools-*` and `responses-*` chains.
- The placeholder key is not authentication. Anyone who can reach the gateway can use the Claude accounts behind it. Keep the listener on a private network or add an authentication policy in front of it.
- `anthropic-oauth-*` (pass the client's own token through) stays defined, but is no longer in the `oauth-tools-*` chains. A placeholder key would get a 401 from it, and 401 is not retried.

## Repeatable checks on the gateway host

Run the first command to read recent Enterprise request metadata. The second sends billable requests through the three local CLIs and four curl probes. Use a private HTTPS listener and a host with the token sync, Vertex, OpenRouter, metrics and Jaeger enabled.

```sh
python3 scripts/verify-native-cli.py --minutes 30
GATEWAY_URL="https://<gateway-host>:8448" python3 scripts/verify-native-cli.py --live
```

The live check creates an isolated temporary home under the private gateway directory. Each tool prompt asks the client to read a different value from a sample README. The expected value stays out of the prompt. The verifier checks the answer, request time, host, client, route, resolved provider, token counts and Jaeger trace. A Claude account request must go directly to `api.anthropic.com`, and any request through the retired loopback hop on port 18782 fails the check. It also checks aggregate token counter increases and the router tier header for `auto`. Run during a quiet interval because counters include concurrent traffic. A closed account should fail its individual pin check even when the pooled route succeeds.

In Grafana Explore, select Prometheus and query `sum by (gen_ai_system, gen_ai_response_model) (increase(agentgateway_gen_ai_client_token_usage_sum[5m]))`. For a single request, paste the printed trace ID into the Tempo trace ID search or open `http://localhost:16686/trace/<trace-id>` on the host. A trace ID in SQLite alone does not confirm export. The verifier never prints request or response bodies.
