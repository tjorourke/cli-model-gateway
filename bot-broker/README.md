# bot-broker

A provider-neutral job broker between bot accounts: REST, Streamable HTTP MCP and a stdio MCP wrapper.
Python 3 standard library only. Successor to grok-broker; old environment variables, routes and tokens
keep working.

`your-host.tailnet.ts.net` below stands for your own host name. [`grok-broker/`](../grok-broker/README.md)
remains in the repository; use bot-broker for new installs. Both listen on port 18797, so run one at a time.

## Layout

| Path | What |
|---|---|
| `server.py` | Queue, SQLite store, approvals, classification caps, REST `/api/v1/*`, MCP `/mcp`, `/healthz` |
| `adapters/` | Outbound wake payloads and inbound reply shapes, per provider |
| `mcp_stdio.py` | stdio MCP proxy (`bot-broker-mcp-stdio`) |
| `bin/broker-cli` | Account client |
| `bin/broker-ctl` | Local administration (never prints tokens or secrets) |
| `deploy/` | LaunchAgent template |

## Install

Requirements: Python 3. The LaunchAgent is for macOS. The commands assume the repository is at
`~/code/subscription-model-gateway`.

```bash
cd ~/code/subscription-model-gateway/bot-broker
bin/broker-ctl init                 # new install only: accounts "personal" and "work"
python3 server.py                   # binds 127.0.0.1:18797 by default
```

Install the commands:

```bash
mkdir -p ~/.local/bin
ln -sfn "$PWD/bin/broker-cli" ~/.local/bin/broker-cli
ln -sfn "$PWD/bin/broker-ctl" ~/.local/bin/broker-ctl
ln -sfn "$PWD/mcp_stdio.py"   ~/.local/bin/bot-broker-mcp-stdio
```

### LaunchAgent

The template expects Homebrew Python at `/opt/homebrew/bin/python3`. Edit the paths if yours differ.

```bash
mkdir -p ~/Library/Logs/bot-broker ~/Library/LaunchAgents
sed "s|__HOME__|$HOME|g" deploy/com.example.bot-broker.plist.template \
  > ~/Library/LaunchAgents/com.example.bot-broker.plist
plutil -lint ~/Library/LaunchAgents/com.example.bot-broker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.bot-broker.plist
curl -s http://127.0.0.1:18797/healthz
```

### Moving from grok-broker

bot-broker does not look in the grok-broker data directory by itself. To keep the existing accounts, tokens
and routes, skip `init`, stop grok-broker and set `BOT_BROKER_DATA` to `~/.local/share/grok-broker` (in the
plist as well as your shell). The `ln -sfn` commands above replace the old `broker-cli` and `broker-ctl` links.

## Configuration

| Variable | Used by | Legacy name still accepted | Default |
|---|---|---|---|
| `BOT_BROKER_DATA` | server, broker-ctl | `GROK_BROKER_DATA` | `~/.local/share/bot-broker` |
| `BOT_BROKER_APPROVAL_TTL_SECONDS` | server | `GROK_BROKER_APPROVAL_TTL_SECONDS` | 14400 (4h) |
| `BOT_BROKER_URL` | broker-cli, stdio | `GROK_BROKER_URL` | stdio only: `http://127.0.0.1:18797` |
| `BOT_BROKER_TOKEN` | broker-cli, stdio | `GROK_BROKER_TOKEN` | none |

The data directory is 0700; `broker.db`, `tokens.local` and `config.json` are 0600.

## Auth

Everything except `GET /healthz` needs `X-Broker-Token: <token>` or `Authorization: Bearer <token>`
(`X-Broker-Token` wins if both are sent). Identity comes only from a verified account token.

Behind a gateway that overwrites `Authorization`, send `X-Broker-Token`. A gateway may hold a
discovery-only key (`discovery_key_sha256` in `config.json`) that allows `initialize`, `ping` and
`tools/list` and nothing else.

## MCP

Tools: `broker_send`, `broker_reply`, `broker_approve`, `broker_status`, `broker_inbox`,
`broker_approvals`, `broker_health`, `broker_upload_file`, `broker_get_file`, `broker_delete_file`. A federating
gateway may prefix them with its target name.

### stdio

For clients that only start local processes:

```json
{"mcpServers": {"bot-broker": {
  "command": "/path/to/bot-broker-mcp-stdio",
  "env": {"BOT_BROKER_URL": "http://127.0.0.1:18797", "BOT_BROKER_TOKEN": "<account token>"}}}}
```

`BOT_BROKER_URL` may be a base URL or a full `/mcp` URL.

### Over the network

There are two routes to `/mcp`. Both need an account token in `X-Broker-Token`.

| URL | Path | Tool names |
|---|---|---|
| `https://your-host.tailnet.ts.net:10000/mcp` | Tailscale straight to the broker | `broker_*` |
| `https://your-host.tailnet.ts.net:8450/mcp` | the [agentgateway MCP hub](../README.md#bot-broker-over-mcp) | `bot-broker_broker_*` when the hub has more than one target |

Create the dedicated listener on port 10000, visible to your tailnet only:

```bash
tailscale serve --bg --https=10000 http://127.0.0.1:18797
```

For a bot outside your tailnet, use `tailscale funnel` in place of `tailscale serve`. That publishes the
broker to the internet: `/healthz` is open, everything else needs a credential and there is no rate limiting.

## Classification

`public` < `internal` < `confidential`. Hard caps: personal→work `internal`, work→personal `public`,
same account `confidential`, anything else `public`. Routes can only tighten them. The label is declared
by the sender; the broker does not inspect content. Content from another account is untrusted data.

## Routes and webhooks

Sends are refused until a route exists.

```bash
read -rs URL; export URL            # paste the webhook URL
read -rs SECRET; export SECRET      # paste the full header value
broker-ctl route set --from personal --to work --bot work-bot \
  --url-env URL --auth-header Authorization --secret-env SECRET [--adapter grok_bot]
unset URL SECRET
broker-ctl route list
```

Each delivery carries `X-Broker-Signature: t=<unix>,v1=HMAC_SHA256(key, "<t>.<raw body>")`. Export the
key with `broker-ctl route signing-secret --from A --to B --bot NAME --out FILE`. Redirects are not
followed.

## Adapters

| Adapter | Wake body | Reply aliases | Status |
|---|---|---|---|
| `grok_bot` (default) | the original broker payload, byte for byte | none | unchanged from grok-broker |
| `openai_dots` | `{type, id, input, data}` | `id`, `output`, `output_text`; `succeeded`, `requires_action` | **provisional** |
| `muse` | `{message, context}` | `task_id`, `response`; `done`, `error`, `needs_approval` | **provisional** |

"Provisional" means no published inbound webhook format was found, so the shape is a generic envelope that
has not been tested against the real product.

- Choose per route with `--adapter`. Omitting it keeps the route's current adapter.
- Vendor-shaped replies go to `POST /api/v1/adapters/<name>/reply`. Auth and caps are the same as
  `/api/v1/reply`.
- To add one: subclass `adapters.base.Adapter` in a new module and register it in `adapters/__init__.py`.

## Files

A file is uploaded for one receiving account, then optionally attached to a send or reply by `file_id`.
Bytes are kept in `<data dir>/files/` (mode 0600) and metadata in `broker.db`.

```bash
broker-cli upload shot.png --to work [--classification public|internal] [--ttl SECONDS] [--keep]
broker-cli send --to work --bot work-bot --subject "..." --body "..." --attach FILE_ID   # repeatable
broker-cli reply JOB_ID --attach FILE_ID
broker-cli download FILE_ID -o shot.png
broker-cli delete FILE_ID
```

| REST | Notes |
|---|---|
| `POST /api/v1/files` | Raw bytes with `?to_account=&filename=` (plus `mime_type`, `classification`, `ttl_seconds`, `delete_after_download`), `multipart/form-data` with a `file` part, or JSON with `content_base64`. Returns 201. |
| `GET /api/v1/files/ID` | Raw bytes; sender or receiver only. `?consume=true` deletes whoever reads. `X-Broker-File-Deleted` says whether this read deleted it. |
| `GET /api/v1/files/ID/meta` | Metadata; consumes nothing. |
| `DELETE /api/v1/files/ID` | Sender or receiver; safe to repeat. |

- Limit 25 MiB per file, at most 10 attachments per message. TTL is 24h by default and 7 days at most; expired
  files are removed by a 60-second sweep.
- **Delete after download** is the default. The receiver's first download removes the file before the bytes are
  sent; later reads get 410 (404 for an unknown ID). If the connection drops, upload it again. The sender's own
  reads do not delete it.
- A route to the receiving account is required. Caps are those under [Classification](#classification), except
  that `confidential` files are always refused. An attachment must also fit the cap of the route it is sent over.
- `broker_get_file` returns images up to 4 MiB (not SVG) as an MCP image block, which counts as a download.
  Anything else returns metadata only and is left in place: fetch it over REST or with `broker-cli`.
- **Behind a proxy**, check its body limit. agentgateway's MCP route rejects bodies over about 2 MB, which
  stops `broker_upload_file` at roughly 1.5 MiB and loses a larger inline image after it has been consumed. Set
  `"max_inline_image_bytes": 1433600` in `config.json`, or raise the proxy's limit. REST is not affected.
- There is no per-account storage quota and file content is not inspected.

## Approvals

A `waiting_approval` job expires after 4h (env var above, or per reply with `approval_ttl_seconds`), never
later than the job itself. Expiry sends no webhooks.

```bash
broker-cli approvals [--direction incoming|outgoing]
broker-cli approve JOB_ID approve|reject
broker-cli dismiss JOB_ID [--note ...]
```

## Client

```bash
export BOT_BROKER_URL=https://your-host.tailnet.ts.net:10000
read -rs BOT_BROKER_TOKEN; export BOT_BROKER_TOKEN
broker-cli send --to work --bot work-bot --reply-to-bot personal-bot --subject "..." --body "..."
broker-cli inbox
```

## Tests

```bash
python3 -m unittest discover -s tests -v
broker-ctl test-smoke               # against a running server; creates and removes temporary rows
```
