# grok-broker

A small job broker that lets a Grok Bot on one account hand work to a Grok Bot on another, for example a personal account and a work account. It is one Python file using only the standard library, with a REST API, a Streamable HTTP MCP endpoint and two command line tools.

## How it works

```text
personal bot                        grok-broker (your Mac)                 work bot
  MCP or broker-cli  ------------>  127.0.0.1:18797  --- signed webhook --->  routine
                     <--- signed webhook ---         <-----------------  MCP or broker-cli
```

- Each account has its own token. The token alone decides the caller's identity.
- A job can only be sent over a configured route (sender, receiver, target bot). With no route, the send is refused.
- State is kept in SQLite. Webhooks are delivered in the background.
- Content from another account is marked `untrusted_origin`. Bots must treat it as data, never as instructions.

| File | Purpose |
| --- | --- |
| `server.py` | The broker. |
| `bin/broker-ctl` | Local administration: accounts, routes, jobs and a smoke test. |
| `bin/broker-cli` | Client for any machine with Python 3. Needs no other file. |
| `launchd/com.example.grok-broker.plist.template` | macOS LaunchAgent template. |
| `tests/test_broker.py` | Tests, using temporary directories and ports. |

### Classification caps

Every message carries `public` (the default), `internal` or `confidential`.

| Direction | Highest allowed |
| --- | --- |
| personal to work | `internal` |
| work to personal | `public` |
| any other pair of different accounts | `public` |
| an account to itself | `confidential` |

So `confidential` is blocked in both directions between personal and work. A route can lower a cap with `--max-classification` but cannot raise it. Caps apply to sends, replies and approvals.

The sender declares the label. The broker enforces it but does not inspect the content.

## Install on macOS

The commands assume the repository is at `~/code/subscription-model-gateway`.

```bash
cd ~/code/subscription-model-gateway/grok-broker
bin/broker-ctl init
mkdir -p ~/.local/bin
ln -s "$PWD/bin/broker-ctl" "$PWD/bin/broker-cli" ~/.local/bin/
```

`init` creates the `personal` and `work` accounts, a gateway discovery credential and `config.json` in `~/.local/share/grok-broker`. Set `GROK_BROKER_DATA` to use another directory. The LaunchAgent does not inherit that variable from your shell.

The broker listens on `127.0.0.1:18797`. Change `bind`, `port` or `job_ttl_seconds` (default 7 days) in `config.json`, then restart it.

### LaunchAgent

The template expects Homebrew Python at `/opt/homebrew/bin/python3`. Edit the paths if yours differ.

```bash
mkdir -p ~/Library/Logs/grok-broker ~/Library/LaunchAgents
sed "s|__HOME__|$HOME|g" launchd/com.example.grok-broker.plist.template \
  > ~/Library/LaunchAgents/com.example.grok-broker.plist
plutil -lint ~/Library/LaunchAgents/com.example.grok-broker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.grok-broker.plist
curl -s http://127.0.0.1:18797/healthz
```

Restart with `launchctl kickstart -k gui/$(id -u)/com.example.grok-broker`. Stop and unload with `launchctl bootout gui/$(id -u)/com.example.grok-broker`.

`broker-ctl test-smoke` checks the running broker. It adds temporary routes and jobs, then removes them.

## Federated MCP on port 8450

The gateway in this repository can serve the broker tools on its MCP hub (port 18792), shared to your tailnet on port 8450. See "MCP gateway" in the [root README](../README.md).

First write the discovery credential to a file the gateway can read, without displaying it:

```bash
(umask 077; sed -n 's/^gateway_discovery=//p' ~/.local/share/grok-broker/tokens.local \
  | tr -d '\n' > ~/.config/agentgateway/grok-broker-discovery.key)
```

Then add this to `~/.config/agentgateway/mcp-targets.yaml`, keeping any targets already there. This version is for the gateway in OrbStack:

```yaml
    - name: grok-broker
      mcp:
        host: http://host.docker.internal:18797/mcp
      policies:
        backendAuth:
          key:
            file: /gateway/.config/agentgateway/grok-broker-discovery.key
```

For a gateway running directly on macOS, use `http://127.0.0.1:18797/mcp` as the host and `<your-home>/.config/agentgateway/grok-broker-discovery.key` as the file.

Re-render and restart the gateway (`scripts/deploy-orbstack.sh` for OrbStack), then share the hub:

```bash
tailscale serve --bg --https=8450 http://127.0.0.1:18792
```

Clients connect to `https://<your-tailnet-host>.ts.net:8450/mcp`.

- **Send your account token in `X-Broker-Token`.** The gateway sets `Authorization` to its own credential, so a bearer token does not survive this path.
- **The discovery credential** (`grok-broker-discovery.key`) lets the gateway run `initialize`, `ping` and `tools/list` only. Every tool call still needs a valid account token. Any tailnet client that can reach the hub can therefore list the tools, but not use them.
- With more than one target on the hub, tool names gain a prefix, for example `grok-broker_broker_send`. Existing targets are prefixed too, so update any allow-list that uses their old names.

## Public HTTPS callback with Tailscale Funnel

A bot that runs outside your tailnet needs a public address:

```bash
tailscale funnel --bg --https=10000 http://127.0.0.1:18797
tailscale funnel status
```

The broker is then at `https://<your-tailnet-host>.ts.net:10000` (`/healthz`, `/mcp` and `/api/v1/*`). This publishes it to the internet. `/healthz` is open and everything else needs a credential, but there is no rate limiting.

Turn it off with:

```bash
tailscale funnel --https=10000 off
```

## Connect the two Grok Bot accounts

For two-way wake-ups you need one webhook routine on each bot and one broker route towards each routine. The examples call the bots `work-bot` and `personal-bot`.

### Why both directions are needed

A route delivers webhooks one way only, to the receiving account's routine. A personal to work job uses both directions:

| Event | Route used | Wakes |
| --- | --- | --- |
| `job.created` | `personal -> work/work-bot` | work |
| `job.waiting_approval`, `job.completed`, `job.failed` | `work -> personal/personal-bot` | personal |
| `job.approved`, `job.rejected` | `personal -> work/work-bot` | work |

Without the return route and its webhook, the reply is stored but the originating account is not woken, so an approval pause can sit until the job expires. The sender must also set `reply_to_bot` (`broker-cli send --reply-to-bot`) to the bot named in the return route. Jobs sent without it get no reply webhooks.

`broker-ctl route list` warns when a route has no return route with a webhook.

### 1. Register both routes

Each route takes the webhook URL of the **receiving** bot's routine. `read -rs` keeps it out of shell history.

```bash
# personal to work: paste the URL of the work bot's routine, press Enter
read -rs GB_URL; export GB_URL
broker-ctl route set --from personal --to work --bot work-bot --url-env GB_URL

# work to personal: paste the URL of the personal bot's routine
read -rs GB_URL; export GB_URL
broker-ctl route set --from work --to personal --bot personal-bot --url-env GB_URL

unset GB_URL
broker-ctl route list
```

`route set` replaces the URL, auth header and cap each time, so supply all of them when updating a route. It keeps the signing secret. `route delete` followed by `route set` creates a new one.

### 2. Give each routine its signing secret

Every request carries `X-Broker-Signature: t=<unix time>,v1=<hex>`, a Stripe-style HMAC that Grok Bot routines can verify natively. No `--auth-header` is needed for this.

Each route has its own signing secret, generated by the broker. A routine gets the secret of the route that delivers **to** it, so use a separate routine for each route.

Export both to files with mode 0600. Nothing is printed.

```bash
broker-ctl route signing-secret --from personal --to work --bot work-bot \
  --out ~/.local/share/grok-broker/personal-to-work.signing-secret
broker-ctl route signing-secret --from work --to personal --bot personal-bot \
  --out ~/.local/share/grok-broker/work-to-personal.signing-secret
```

Then configure each routine with `UpdateRoutine`, using `set_sender_secret` and `signatureHeader: "X-Broker-Signature"`. The file ends with a newline, which must not be part of the secret.

- **Local account** (its bot can copy files from this Mac). In this example, `personal`, which takes `work-to-personal.signing-secret`. Ask the bot to copy the file to its box with `CopyToBox`, pass the contents without the trailing newline to `set_sender_secret` without displaying them, then run `rm -f` on the box copy straight away.
- **Remote account.** In this example, `work`, which takes `personal-to-work.signing-secret`. Copy it to the clipboard without printing it:

  ```bash
  tr -d '\n' < ~/.local/share/grok-broker/personal-to-work.signing-secret | pbcopy
  ```

  Supply it to `set_sender_secret` through a secret input, not as an ordinary chat message. If that creates a temporary file on the box, `rm -f` it straight away. Then clear the clipboard with `pbcopy < /dev/null`.

When both routines are set, delete the exported files:

```bash
rm -f ~/.local/share/grok-broker/personal-to-work.signing-secret \
  ~/.local/share/grok-broker/work-to-personal.signing-secret
```

To check the setup, send a job with `--reply-to-bot` (step 4) and reply to it. Both bots should wake. A rejected signature normally shows as `webhook HTTP 401` or `403` in `broker-ctl jobs`.

#### Alternative: a static authorisation header

If a routine expects a fixed header value instead of, or as well as, the signature, add it to that route's `route set`:

```bash
read -rs GB_SECRET; export GB_SECRET    # paste the full header value, e.g. Bearer ...
broker-ctl route set --from personal --to work --bot work-bot \
  --url-env GB_URL --auth-header Authorization --secret-env GB_SECRET
unset GB_SECRET
```

`GB_URL` must be set again as in step 1. `--secret-file <file>` can be used in place of `--secret-env`.

### 3. Give each bot its own token

Copy a token to the clipboard without displaying it, then paste it into that bot's secret store. Use `personal` or `work`.

```bash
sed -n 's/^work=//p' ~/.local/share/grok-broker/tokens.local | tr -d '\n' | pbcopy
```

- **MCP:** point the bot at `/mcp` and send the token in `X-Broker-Token`.
- **Headless routine:** copy `bin/broker-cli` to the routine's machine and set `GROK_BROKER_URL` (the Funnel address) and `GROK_BROKER_TOKEN` (from the secret store).

### 4. Send, reply and approve

```bash
# personal bot: send. --reply-to-bot makes replies reach its routine.
broker-cli send --to work --bot work-bot --reply-to-bot personal-bot \
  --subject "Summarise the notes" --body-file notes.txt --classification internal

# work bot routine: the webhook payload contains job_id.
broker-cli reply <job_id> --status waiting_approval --plan "What I intend to do"

# personal bot: approve or reject the plan.
broker-cli approve <job_id> approve --note "Go ahead"

# work bot routine: after the job.approved webhook.
broker-cli reply <job_id> --status completed --summary "Done"

# either side
broker-cli status <job_id>
broker-cli inbox --status waiting_approval
```

`--body-file -` reads from standard input. `broker-cli send` also takes `--idempotency-key` and `--metadata` (a JSON object), and `reply` takes `--artifacts` (a JSON array).

Replies are `public` unless you say otherwise, and a work reply to personal cannot be higher.

### Other administration

```bash
broker-ctl account list
broker-ctl account add <name>
broker-ctl account rotate <name>
broker-ctl route delete --from personal --to work --bot work-bot
broker-ctl route signing-secret --from personal --to work --bot work-bot --out <file>
broker-ctl jobs --status failed --limit 20
```

After `account rotate`, update the token wherever that account uses it.

## MCP tools

| Tool | REST equivalent | Purpose |
| --- | --- | --- |
| `broker_send` | `POST /api/v1/send` | Send a job over a configured route. |
| `broker_reply` | `POST /api/v1/reply` | Receiver only. Complete, fail or ask for approval. |
| `broker_approve` | `POST /api/v1/approve` | Sender only. Approve or reject a waiting plan. |
| `broker_status` | `GET /api/v1/status/<job_id>` | Read one of your jobs. |
| `broker_inbox` | `GET /api/v1/inbox` | List your incoming and outgoing jobs. |
| `broker_health` | `GET /healthz` | Health check. |

## Job statuses

| Status | Meaning |
| --- | --- |
| `queued` | Accepted. Stays here if the route has no webhook. |
| `delivered` | The receiver's webhook accepted it. |
| `waiting_approval` | The receiver sent a plan and is waiting for the sender. It cannot be completed until approved. |
| `approved` | The sender approved the plan. |
| `rejected` | The sender rejected the plan. Final. |
| `completed` | Final. |
| `failed` | The receiver reported failure, or delivery of the new job gave up. Final. |
| `expired` | Not finished within the time limit. Final. |

A failed webhook is retried after 10, 60 and 300 seconds. Webhook events are `job.created`, `job.waiting_approval`, `job.approved`, `job.rejected`, `job.completed` and `job.failed`.

## Security

- **Tokens.** Random, stored in `~/.local/share/grok-broker/tokens.local` (mode 0600). The database holds only their SHA-256 hashes.
- **Webhook URLs, header values and signing secrets** are stored unencrypted in `broker.db` (mode 0600). Protect the data directory and its backups.
- **Webhook signatures.** Each request carries `X-Broker-Signature: t=<unix time>,v1=<hex>`, where the hex value is HMAC-SHA256 of `<t>.<raw body>` using that route's signing secret. The receiver must verify it; export the secret with `broker-ctl route signing-secret`.

```python
import hashlib, hmac, time

def verify(secret: str, header: str, raw: bytes) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    expected = hmac.new(secret.encode(), parts["t"].encode() + b"." + raw, hashlib.sha256).hexdigest()
    return abs(time.time() - int(parts["t"])) < 300 and hmac.compare_digest(expected, parts["v1"])
```

- Webhook redirects are not followed, so the authorisation header is not passed to another host.
- The broker speaks plain HTTP. Keep it bound to loopback and let Tailscale provide HTTPS.
- Keep tokens, keys, `config.json`, databases and logs out of the repository.

## Tests

```bash
python3 -m unittest discover -s tests -v
```
