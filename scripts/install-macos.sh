#!/usr/bin/env bash
# Installs or refreshes the subscription-model-gateway LaunchAgents on macOS. Safe to run
# again: it checks the prerequisites, renders the agents from the templates in launchd/
# for this checkout and this user, and restarts them. It works from any checkout location.
# It never reads or prints the contents of the secrets file.
#
#   install-macos.sh                       install and restart the agents
#   install-macos.sh --render-only <dir>   only render the plists into <dir> and lint them
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
agentgateway_bin="$HOME/.agentgateway/bin/agentgateway"
env_file="$HOME/.config/agentgateway/env"
agents_dir="$HOME/Library/LaunchAgents"
labels="local.subscription-model-gateway.bridge local.subscription-model-gateway.agentgateway"
domain="gui/$(id -u)"

say() { echo "install-macos: $*"; }
die() { echo "install-macos: $*" >&2; exit 1; }

render_only=""
if [ "${1:-}" = "--render-only" ]; then
  [ -n "${2:-}" ] || die "--render-only needs an output directory"
  render_only="$2"
elif [ "$#" -gt 0 ]; then
  die "unknown argument: $1"
fi

# replace_literal <text> <search> <replacement>: sets REPLY to <text> with every <search>
# replaced, everything taken literally.
replace_literal() {
  local rest="$1" search="$2" replacement="$3" out=""
  while [[ "$rest" == *"$search"* ]]; do
    out+="${rest%%"$search"*}$replacement"
    rest="${rest#*"$search"}"
  done
  REPLY="$out$rest"
}

# xml_escape <text>: sets REPLY to <text> made safe for the inside of a plist <string>.
xml_escape() {
  replace_literal "$1" "&" "&amp;"
  replace_literal "$REPLY" "<" "&lt;"
  replace_literal "$REPLY" ">" "&gt;"
}

# render_plist <label> <target>: writes launchd/<label>.plist.template to <target> with
# __HOME__, __REPO_DIR__, __NODE_BIN__ and __NODE_DIR__ replaced, then lints the result.
render_plist() {
  local label="$1" target="$2" template="$root/launchd/$1.plist.template" text
  [ -f "$template" ] || die "missing $template"
  text="$(<"$template")"
  xml_escape "$HOME";                replace_literal "$text" "__HOME__" "$REPLY";      text="$REPLY"
  xml_escape "$root";                replace_literal "$text" "__REPO_DIR__" "$REPLY";  text="$REPLY"
  xml_escape "$node_bin";            replace_literal "$text" "__NODE_BIN__" "$REPLY";  text="$REPLY"
  xml_escape "$(dirname "$node_bin")"; replace_literal "$text" "__NODE_DIR__" "$REPLY"; text="$REPLY"
  printf '%s\n' "$text" > "$target"
  chmod 644 "$target"
  plutil -lint "$target" >/dev/null || die "the rendered $label.plist is not a valid plist"
}

# --- Checks ---------------------------------------------------------------
[ "$(uname -s)" = "Darwin" ] || die "this script is for macOS only"

# launchd does not use your shell's PATH, so the Node.js agents get an absolute Node.js
# path: NODE_BIN if set, otherwise Homebrew's, otherwise the first node on PATH.
node_bin="${NODE_BIN:-/opt/homebrew/bin/node}"
if [ ! -x "$node_bin" ] && [ -z "${NODE_BIN:-}" ]; then
  node_bin="$(command -v node || true)"
fi
[ -n "$node_bin" ] && [ -x "$node_bin" ] || die "Node.js not found (looked for /opt/homebrew/bin/node and node on PATH; set NODE_BIN to its absolute path)"
case "$node_bin" in /*) ;; *) die "the Node.js path must be absolute, got $node_bin" ;; esac
case "$HOME$root$node_bin" in *$'\n'*) die "paths that contain a newline are not supported" ;; esac
node_major="$("$node_bin" -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 20 ] || die "Node.js 20 or later is required, found major version $node_major"

if [ -n "$render_only" ]; then
  mkdir -p "$render_only"
  for label in $labels; do
    render_plist "$label" "$render_only/$label.plist"
    say "rendered $render_only/$label.plist"
  done
  exit 0
fi

[ -x "$agentgateway_bin" ] || die "Solo Enterprise for agentgateway binary not found at $agentgateway_bin"

for file in \
  "$root/cli-openai-bridge/src/server.js" \
  "$root/agentgateway/agentgateway.yaml" \
  "$root/agentgateway/agentgateway.no-openrouter.yaml" \
  "$root/agentgateway/costs-local-zero.json" \
  "$root/gemini-web/bin/gemini-web.js" \
  "$root/grok-web/bin/grok-web.js"; do
  [ -f "$file" ] || die "missing $file"
done
for file in "$root/agentgateway/scripts/run-agentgateway.sh" "$root/gemini-web/gemini-web.sh" "$root/grok-web/grok-web.sh"; do
  [ -x "$file" ] || die "$file is missing or not executable"
done

for cli in gemini-web grok-web; do
  if [ ! -d "$root/$cli/node_modules" ]; then
    say "installing $cli dependencies"
    (cd "$root/$cli" && PATH="$(dirname "$node_bin"):$PATH" npm ci --omit=dev)
  fi
done

# Render into a scratch directory first, so that nothing is stopped if a plist is invalid.
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
for label in $labels; do
  render_plist "$label" "$staging/$label.plist"
done

if [ ! -e "$env_file" ]; then
  say "warning: $env_file does not exist yet, agentgateway will not start without a licence key (see README)"
fi

# --- Stop -----------------------------------------------------------------
for label in $labels; do
  launchctl bootout "$domain/$label" 2>/dev/null || true
done

# Migration: earlier versions of this repository installed the same two services under
# personal labels of the form com.<name>.cli-openai-bridge and com.<name>.agentgateway-cli.
# They bind the same ports as the agents above, so boot them out and remove their plists.
# A plist is only removed when its content shows that it is one of ours.
legacy_pattern='^com\.[A-Za-z0-9_-]+\.(cli-openai-bridge|agentgateway-cli)$'
legacy_labels="$(launchctl list 2>/dev/null | awk '{ print $3 }' | grep -E "$legacy_pattern" || true)"
for plist in "$agents_dir"/com.*.cli-openai-bridge.plist "$agents_dir"/com.*.agentgateway-cli.plist; do
  [ -f "$plist" ] || continue
  label="$(basename "$plist" .plist)"
  [[ "$label" =~ $legacy_pattern ]] || continue
  grep -q -e 'cli-openai-bridge/src/server\.js' -e 'agentgateway/scripts/run-agentgateway\.sh' "$plist" || continue
  legacy_labels="$legacy_labels"$'\n'"$label"
done
for label in $(printf '%s\n' "$legacy_labels" | sort -u); do
  if launchctl bootout "$domain/$label" 2>/dev/null; then
    say "stopped the old agent $label"
  fi
  plist="$agents_dir/$label.plist"
  if [ -f "$plist" ] && grep -q -e 'cli-openai-bridge/src/server\.js' -e 'agentgateway/scripts/run-agentgateway\.sh' "$plist"; then
    rm -f "$plist"
    say "removed the old $plist"
  fi
done

# Migration: the loopback claude-oauth-injector agent and the token-sync agent are retired.
# Claude Code now sends its own subscription login through the gateway.
retired_label="local.subscription-model-gateway.injector"
if launchctl bootout "$domain/$retired_label" 2>/dev/null; then
  say "stopped the retired agent $retired_label"
fi
plist="$agents_dir/$retired_label.plist"
if [ -f "$plist" ] && grep -q 'claude-oauth-injector/src/server\.js' "$plist"; then
  rm -f "$plist"
  say "removed the retired $plist"
fi
retired_label="local.subscription-model-gateway.token-sync"
if launchctl bootout "$domain/$retired_label" 2>/dev/null; then
  say "stopped the retired agent $retired_label"
fi
plist="$agents_dir/$retired_label.plist"
if [ -f "$plist" ] && grep -q 'sync-claude-oauth-tokens\.mjs' "$plist"; then
  rm -f "$plist"
  say "removed the retired $plist"
fi

# The gemini-web and grok-web daemons keep their JavaScript in memory. Stop them so
# that the next request starts them again from this checkout.
for cli in gemini-web grok-web; do
  PATH="$(dirname "$node_bin"):$PATH" "$root/$cli/$cli.sh" daemon stop >/dev/null 2>&1 ||
    say "warning: could not stop the $cli daemon"
done

# --- Permissions ------------------------------------------------------------
# gemini-web state (usage log, daemon log, sessions) is private to this user.
state_dir="$HOME/.gemini-web-cli"
if [ -d "$state_dir" ] && [ ! -L "$state_dir" ]; then
  find "$state_dir" -type d -exec chmod 700 {} +
  find "$state_dir" -type f -exec chmod 600 {} +
fi

# The same for grok-web (auth-state.json, usage log, daemon log). Its browser profile
# lives inside this directory: the profile directory itself is set to 0700, which keeps
# everything in it private, and the files the browser manages inside it are left alone.
state_dir="$HOME/.grok-web-cli"
if [ -d "$state_dir" ] && [ ! -L "$state_dir" ]; then
  find "$state_dir" -path "$state_dir/profile" -prune -o -type d -exec chmod 700 {} +
  find "$state_dir" -path "$state_dir/profile" -prune -o -type f -exec chmod 600 {} +
  if [ -d "$state_dir/profile" ] && [ ! -L "$state_dir/profile" ]; then chmod 700 "$state_dir/profile"; fi
fi

# --- Install and start --------------------------------------------------------
mkdir -p "$agents_dir"
for label in $labels; do
  cp "$staging/$label.plist" "$agents_dir/$label.plist"
  chmod 644 "$agents_dir/$label.plist"
done

bootstrap() {
  # launchd can need a moment after bootout before the label can be loaded again.
  local label="$1" attempt
  for attempt in 1 2 3 4 5; do
    if launchctl bootstrap "$domain" "$agents_dir/$label.plist" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  die "could not bootstrap $label (try: launchctl print $domain/$label)"
}
for label in $labels; do
  bootstrap "$label"
  say "started $label"
done

say "done. Logs: ~/Library/Logs/cli-openai-bridge.log, ~/Library/Logs/agentgateway-cli.log"
