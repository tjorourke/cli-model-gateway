#!/usr/bin/env bash
# End-to-end smoke test of the running stack: each backend through the bridge, the
# Claude profiles (/claude/primary, /claude/secondary and their status), the virtual tiers and the grok alias through agentgateway, streaming, the UI and the
# model list.
# Prints one PASS/FAIL line per check and exits non-zero if any check failed.
#
# It sends real prompts ("Reply with OK") through the real CLIs, so it uses a little
# subscription quota. It sends no credentials and never prints any secret.
#
# Optional overrides: BRIDGE_URL, GATEWAY_URL, UI_URL, SMOKE_TIMEOUT (seconds).
#
# Without GATEWAY_URL or UI_URL the gateway and the UI are tried through Tailscale first:
# SMOKE_TAILSCALE_GATEWAY_URL and SMOKE_TAILSCALE_UI_URL if set, otherwise
# https://<this machine's tailnet name>:8448 and :8449 when the tailscale CLI can report
# the name. If there is no Tailscale URL, or it cannot be reached, loopback is used.
set -uo pipefail

bridge="${BRIDGE_URL:-http://127.0.0.1:18780}"
ts_gateway="${SMOKE_TAILSCALE_GATEWAY_URL:-}"
ts_ui="${SMOKE_TAILSCALE_UI_URL:-}"
local_gateway="http://127.0.0.1:18790"
local_ui="http://127.0.0.1:18791"
timeout="${SMOKE_TIMEOUT:-180}"
prompt="Reply with OK"

command -v curl >/dev/null || { echo "smoke-test: curl is required" >&2; exit 2; }
command -v node >/dev/null || { echo "smoke-test: node is required" >&2; exit 2; }

# tailscale_host: this machine's tailnet DNS name (Self.DNSName without the final dot),
# or nothing when the tailscale CLI is missing, not running or not signed in.
tailscale_host() {
  command -v tailscale >/dev/null || return 0
  tailscale status --json 2>/dev/null | node -e '
    let text = "";
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => {
      try {
        const name = String((JSON.parse(text).Self || {}).DNSName || "").replace(/\.$/, "");
        if (/^[A-Za-z0-9.-]+$/.test(name)) process.stdout.write(name);
      } catch {}
    });
  ' 2>/dev/null || true
}
if [ -z "$ts_gateway" ] || [ -z "$ts_ui" ]; then
  ts_host="$(tailscale_host)"
  if [ -n "$ts_host" ]; then
    [ -n "$ts_gateway" ] || ts_gateway="https://$ts_host:8448"
    [ -n "$ts_ui" ] || ts_ui="https://$ts_host:8449"
  fi
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
body="$tmp/body"

passed=0
failed=0
skipped=0
pass() { passed=$((passed + 1)); echo "PASS  $1"; }
fail() { failed=$((failed + 1)); echo "FAIL  $1"; }
skip() { skipped=$((skipped + 1)); echo "SKIP  $1"; }

# http_code <curl arguments...>: writes the response body to $body, prints the status
# code ("000" when there was no HTTP answer at all).
http_code() {
  local code
  : > "$body"
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time "$timeout" "$@" 2>/dev/null)" || true
  echo "${code:-000}"
}

# json_payload <model> [stream]: the chat completion request body.
json_payload() {
  node -e '
    const [model, prompt, stream] = process.argv.slice(1);
    const body = { model, messages: [{ role: "user", content: prompt }] };
    if (stream === "stream") body.stream = true;
    process.stdout.write(JSON.stringify(body));
  ' "$1" "$prompt" "${2:-}"
}

# completion_model: prints the "model" of the completion in $body if its content is a
# non-empty string, otherwise fails.
completion_model() {
  node -e '
    const json = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
    if (typeof content !== "string" || content.trim() === "") process.exit(1);
    process.stdout.write(String(json.model));
  ' "$body" 2>/dev/null
}

# error_code: the OpenAI-style error code or type in $body, if there is one.
error_code() {
  node -e '
    try {
      const error = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).error;
      if (error) process.stdout.write(" (" + String(error.code || error.type || "error") + ")");
    } catch {}
  ' "$body" 2>/dev/null
}

# backend_of <returned model>: which backend a gateway answer came from.
backend_of() {
  case "$1" in
    grok-web-*) echo "grok-web via the bridge" ;;
    gemini-* | claude-* | codex-*) echo "a CLI via the bridge" ;;
    */*) echo "OpenRouter" ;;
    *) echo "unknown backend" ;;
  esac
}

# check_chat <label> <url> <model> [backend]: HTTP 200 and non-empty content. With
# "backend" the PASS line also says which backend the returned model belongs to.
check_chat() {
  local code
  code="$(http_code -H 'Content-Type: application/json' -d "$(json_payload "$3")" "$2")"
  report_chat "$1" "$code" "${4:-}"
}

# report_chat <label> <code> [backend]: the PASS/FAIL line for the answer in $body.
report_chat() {
  local label="$1" code="$2" returned
  if [ "$code" != "200" ]; then
    fail "$label: HTTP $code$(error_code)"
  elif returned="$(completion_model)"; then
    if [ "${3:-}" = "backend" ]; then
      pass "$label: HTTP 200, answered by backend model: $returned ($(backend_of "$returned"))"
    else
      pass "$label: HTTP 200, returned model: $returned"
    fi
  else
    fail "$label: HTTP 200 but the content was empty or unreadable"
  fi
}

# raw_error_code: the bare error code in $body, or nothing.
raw_error_code() {
  node -e '
    try {
      const error = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).error;
      if (error && error.code) process.stdout.write(String(error.code));
    } catch {}
  ' "$body" 2>/dev/null
}

# check_profile_chat <profile> <model>: like check_chat on /claude/<profile>, but a
# profile that is not configured, or that its usage gate has closed, is a SKIP.
check_profile_chat() {
  local label="bridge claude/$1 $2" url="$bridge/claude/$1/v1/chat/completions" code err
  code="$(http_code -H 'Content-Type: application/json' -d "$(json_payload "$2")" "$url")"
  err="$(raw_error_code)"
  if [ "$code" = "503" ] && [ "$err" = "claude_profile_not_configured" ]; then
    skip "$label: profile \"$1\" is not configured in claude-profiles.json"
  elif [ "$code" = "503" ] && [ "$err" = "claude_profile_gated" ]; then
    skip "$label: profile \"$1\" is closed by its usage gate (claude_profile_gated)"
  else
    report_chat "$label" "$code"
  fi
}

reachable() {
  curl -sS -o /dev/null --connect-timeout 5 --max-time 15 "$1" 2>/dev/null
}

# --- 1. Each backend through the bridge directly -------------------------------
echo "Bridge: $bridge"
for model in gemini-carbon gemini-neon gemini-hydrogen; do
  check_chat "bridge $model" "$bridge/gemini/v1/chat/completions" "$model"
done
for model in claude-opus claude-sonnet; do
  check_chat "bridge $model" "$bridge/claude/v1/chat/completions" "$model"
done
# Claude profiles: the first profile is primary when there is no profiles file.
for model in claude-opus claude-sonnet; do
  check_profile_chat primary "$model"
  check_profile_chat secondary "$model"
done
code="$(http_code "$bridge/claude/profiles/status")"
if [ "$code" != "200" ]; then
  fail "GET $bridge/claude/profiles/status: HTTP $code$(error_code)"
elif summary="$(node -e '
    const list = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).profiles;
    if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p.name === "string" && typeof p.open === "boolean")) process.exit(1);
    process.stdout.write(list.map((p) => `${p.name}=${p.open ? "open" : `closed(${p.reason})`}${p.gated ? ` 5h:${p.fiveHourPct ?? "?"}% 7d:${p.sevenDayPct ?? "?"}%` : ""}`).join(", "));
  ' "$body" 2>/dev/null)"; then
  pass "GET $bridge/claude/profiles/status: $summary"
else
  fail "GET $bridge/claude/profiles/status: HTTP 200 but the answer was unreadable"
fi
check_chat "bridge codex-astra" "$bridge/codex/v1/chat/completions" "codex-astra"
for model in grok-web-expert grok-web-fast; do
  check_chat "bridge $model" "$bridge/grok/v1/chat/completions" "$model"
done

# --- 2. Gateway: Tailscale URL, or loopback when there is none or it cannot be reached ---------------
if [ -n "${GATEWAY_URL:-}" ]; then
  gateway="$GATEWAY_URL"
elif [ -z "$ts_gateway" ]; then
  gateway="$local_gateway"
elif reachable "$ts_gateway/v1/models"; then
  gateway="$ts_gateway"
else
  gateway="$local_gateway"
  echo "note: $ts_gateway is unreachable, using $local_gateway"
fi
echo "Gateway: $gateway"

for tier in high medium low; do
  check_chat "gateway $tier" "$gateway/v1/chat/completions" "$tier"
done

# The explicit grok alias: grok-web-expert first, OpenRouter x-ai/grok-4.7 as the fallback
# (grok-web-expert only when the gateway runs without an OpenRouter key). The returned
# model shows which backend answered.
check_chat "gateway grok" "$gateway/v1/chat/completions" "grok" backend

# --- 3. Streaming on low --------------------------------------------------------
code="$(http_code -N -H 'Content-Type: application/json' -d "$(json_payload low stream)" "$gateway/v1/chat/completions")"
if [ "$code" = "200" ] && grep -q 'data: \[DONE\]' "$body"; then
  pass "gateway low stream: HTTP 200, body contains data: [DONE]"
elif [ "$code" = "200" ]; then
  fail "gateway low stream: HTTP 200 but no data: [DONE] in the body"
else
  fail "gateway low stream: HTTP $code$(error_code)"
fi

# --- 4. UI ----------------------------------------------------------------------
if [ -n "${UI_URL:-}" ]; then
  ui="$UI_URL"
elif [ -z "$ts_ui" ]; then
  ui="$local_ui"
elif reachable "$ts_ui/ui"; then
  ui="$ts_ui"
else
  ui="$local_ui"
  echo "note: $ts_ui is unreachable, using $local_ui"
fi
code="$(http_code -L "$ui/ui")"
if [ "$code" = "200" ]; then pass "GET $ui/ui: HTTP 200"; else fail "GET $ui/ui: HTTP $code"; fi

# --- 5. Model list ----------------------------------------------------------------
code="$(http_code "$gateway/v1/models")"
if [ "$code" != "200" ]; then
  fail "GET $gateway/v1/models: HTTP $code"
elif missing="$(node -e '
    const ids = (JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).data || []).map((m) => m.id);
    const missing = ["super-high", "high", "medium", "low", "grok"].filter((id) => !ids.includes(id));
    process.stdout.write(missing.join(", "));
    process.exit(missing.length ? 1 : 0);
  ' "$body" 2>/dev/null)"; then
  pass "GET $gateway/v1/models: lists super-high, high, medium, low, grok"
else
  fail "GET $gateway/v1/models: missing ${missing:-super-high, high, medium, low, grok (unreadable answer)}"
fi

echo
echo "$passed passed, $failed failed, $skipped skipped"
[ "$failed" -eq 0 ]
