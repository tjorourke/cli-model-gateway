# Routing Vertex AI through a corporate gateway

The `vertex-*` models in `agentgateway/agentgateway.yaml` call Google Vertex AI directly with Application Default Credentials (ADC). Some organisations put an internal gateway in front of Vertex AI instead. This guide points the `vertex-*` models at such a gateway and keeps a Google ID token fresh in a file that agentgateway watches.

The corporate gateway must accept the Google ID token of the signed-in user. If it expects a different credential, this guide does not apply.

Nothing here has been tested against a particular gateway. Check each step against your own environment.

## Why not `auth.gcp.type: idToken`

agentgateway can fetch an ID token itself with `auth.gcp.type: idToken`, which takes an `audience`. That works for service account and impersonated service account credentials. It does not work for the user credentials that `gcloud auth application-default login` writes (type `authorized_user`). For those, the source ignores the audience (`build_id_token_credentials` in `crates/agentgateway/src/http/auth/gcp.rs`). The token then carries the OAuth client ID stored in the ADC file as its audience.

`gcloud auth print-identity-token` uses the Google Cloud SDK client instead. A gateway that checks the audience against that client rejects the ADC token. Backend auth has no shell or exec credential helper, so the workaround is to let a small launchd job run gcloud and write the token to a file.

## 1. Set `baseUrl` and file auth on each Vertex model

`params.baseUrl` expands to a host override, a path prefix and TLS (for https URLs). agentgateway appends the Vertex path to it:

```
/v1/projects/<project>/locations/<region>/publishers/<publisher>/models/<model>:<method>
```

So `baseUrl` is the origin of your gateway. Add a path prefix only if the gateway mounts Vertex under one.

Replace `auth.gcp` with a key read from a file. File references are watched, so a rotated file is picked up without a restart. The file holds the bare token, which is sent as `Authorization: Bearer <token>`.

```yaml
- name: vertex-opus
  visibility: internal
  provider: vertex
  params:
    model: claude-opus-5-5
    vertexProject: your-gcp-project
    vertexRegion: global
    baseUrl: https://vertex-gateway.example.com
  auth:
    key:
      file: /Users/alice/.config/agentgateway/vertex-id-token
  health:
    unhealthyExpression: "response.code == 429 || response.code >= 500"
    eviction:
      duration: 900s
      consecutiveFailures: 1
```

Do the same for `vertex-sonnet`, `vertex-haiku` and `vertex-gemini-flash`. The long form `auth: { key: { value: { file: ... } } }` is equivalent.

### Extra headers

To send another header, such as an organisation header, add `auth.credentials`. Each credential needs a `location`, and `key` can be an inline string or `{ file: ... }`.

```yaml
  auth:
    key:
      file: /Users/alice/.config/agentgateway/vertex-id-token
    credentials:
      - location:
          header:
            name: x-org
        key: your-org
```

## 2. Refresh the token with launchd

Create `~/.config/agentgateway/refresh-vertex-token.sh` and make it executable. It writes the token with mode 0600 to a temporary file in the same directory, then moves it over the token file, so agentgateway never reads a half-written file. If gcloud fails, the old token stays in place.

```sh
#!/bin/bash
umask 077
dir="$HOME/.config/agentgateway"
tmp="$(mktemp "$dir/.vertex-id-token.XXXXXX")" || exit 1
if gcloud auth print-identity-token > "$tmp" && [ -s "$tmp" ]; then
  mv -f "$tmp" "$dir/vertex-id-token"
else
  rm -f "$tmp"
  exit 1
fi
```

```sh
chmod 700 ~/.config/agentgateway/refresh-vertex-token.sh
```

Save this as `~/Library/LaunchAgents/local.subscription-model-gateway.vertex-token.plist`. It runs at load and every 1800 seconds. Google ID tokens last about an hour, so this keeps one valid.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>local.subscription-model-gateway.vertex-token</string>
	<key>ProgramArguments</key>
	<array>
		<string>/Users/alice/.config/agentgateway/refresh-vertex-token.sh</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
		<key>HOME</key>
		<string>/Users/alice</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>StartInterval</key>
	<integer>1800</integer>
	<key>StandardOutPath</key>
	<string>/Users/alice/Library/Logs/vertex-token.log</string>
	<key>StandardErrorPath</key>
	<string>/Users/alice/Library/Logs/vertex-token.log</string>
</dict>
</plist>
```

Sign in to gcloud as the same user, then load the job:

```sh
gcloud auth login
plutil -lint ~/Library/LaunchAgents/local.subscription-model-gateway.vertex-token.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.subscription-model-gateway.vertex-token.plist
ls -l ~/.config/agentgateway/vertex-id-token
```

The file should exist with mode `-rw-------`. If it does not, read `~/Library/Logs/vertex-token.log`. To stop the job, run `launchctl bootout "gui/$(id -u)/local.subscription-model-gateway.vertex-token"`.

## 3. Use your own copy of the config

`run-agentgateway.sh` renders the Vertex placeholders but does not know about a corporate gateway. Edit a copy and point `AGENTGATEWAY_CONFIG` at it. The script renders that file in the same way.

```sh
cp agentgateway/agentgateway.yaml ~/.config/agentgateway/corporate.yaml
# edit the four vertex-* models as in step 1
AGENTGATEWAY_CONFIG=~/.config/agentgateway/corporate.yaml agentgateway/scripts/run-agentgateway.sh --render-only /tmp/corporate.rendered.yaml
```

Keep `VERTEX_CLAUDE_PROJECT` and `VERTEX_GEMINI_PROJECT` set in `~/.config/agentgateway/env`, otherwise the script removes the Vertex models. For the LaunchAgent, add `AGENTGATEWAY_CONFIG` to the `EnvironmentVariables` in `~/Library/LaunchAgents/local.subscription-model-gateway.agentgateway.plist` and restart it. Note that `scripts/install-macos.sh` regenerates that plist from the template, so reapply the edit after running it.

The OrbStack container mounts `~/.config/agentgateway` at `/gateway/.config/agentgateway`, so a token file in that directory is already visible there. In the config used for the container, set the path to `/gateway/.config/agentgateway/vertex-id-token`. The container must also be able to reach the corporate gateway, for example over your VPN. When deploying with `scripts/deploy-orbstack.sh`, pass `AGENTGATEWAY_CONFIG` in the same way.

## 4. Verify

Send a request to a tier that reaches a Vertex model. The `tools-low` tier tries `vertex-haiku` first:

```sh
curl -sS http://127.0.0.1:18790/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"tools-low","messages":[{"role":"user","content":"Reply with OK"}]}'
```

Then check the gateway log for the request and its status. A 401 or 403 from the corporate gateway means it rejected the token. Check the audience and the signed-in account.

```sh
tail -n 50 ~/Library/Logs/agentgateway-cli.log
```

For the container, use `docker logs` with the name shown by `docker ps`.
