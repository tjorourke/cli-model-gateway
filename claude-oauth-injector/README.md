# claude-oauth-injector

A loopback upstream for agentgateway `provider: anthropic` models. `POST /<profile>/v1/messages` (and `/count_tokens`) is forwarded to `https://api.anthropic.com` with the OAuth token of `<profile>` from `claude-profiles.json`. The client's own credentials are dropped.

- `GET /status` lists each profile, whether a token is present and seconds to expiry. It never returns a token.
- 503 when a profile has no credentials or the bridge usage gate is closed, so agentgateway fails over.
- 404 for an unknown profile.

The process binds only to IPv4 loopback and sends model traffic only to Anthropic. Configure the local port with `INJECTOR_PORT` (default 18782). `CLAUDE_PROFILES_FILE`, `CLAUDE_BIN` and `INJECTOR_GATE_STATUS_URL` override the profile file, refresh binary and local bridge status URL. Restart the injector after editing profiles. Capped profiles require a matching, open usage gate. Missing or stale readings deny the request.

Run `node --test` from this directory. The injector shares the bridge's profile parser and usage poller and needs no npm dependencies. See [the native CLI gateway guide](../docs/native-cli-gateway.md).
