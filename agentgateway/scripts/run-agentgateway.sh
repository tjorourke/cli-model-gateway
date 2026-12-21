#!/usr/bin/env bash
# Starts Solo Enterprise for agentgateway for the launchd agent
# local.subscription-model-gateway.agentgateway.
#
# The configs in this repository use the placeholders __HOME__ and __REPO_DIR__ in place
# of absolute paths. This script renders the chosen config into a private runtime file
# with the real paths and passes that file to agentgateway.
#
# Google Vertex AI is optional. The configs name the Vertex project and region with
# three more placeholders, filled in from VERTEX_CLAUDE_PROJECT, VERTEX_GEMINI_PROJECT
# and VERTEX_REGION (default: global). When a project variable is unset or empty, the
# models that use its placeholder and the failover targets that point at them are left
# out of the runtime file.
#
#   run-agentgateway.sh                        render, then start agentgateway
#   run-agentgateway.sh --render-only <file>   render the chosen config into <file> and exit
set -euo pipefail

#   run-agentgateway.sh --render-container <file>   render for the Linux Compose service
container=false
if [ "${1:-}" = "--render-container" ]; then
  container=true
  shift
  set -- --render-only "$@"
fi
render_only=""
if [ "${1:-}" = "--render-only" ]; then
  [ -n "${2:-}" ] || { echo "run-agentgateway.sh: --render-only needs an output file" >&2; exit 2; }
  render_only="$2"
elif [ "$#" -gt 0 ]; then
  echo "run-agentgateway.sh: unknown argument: $1" >&2
  exit 2
fi

# Everything agentgateway creates (the SQLite database, its WAL files) stays private.
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
config_dir="$(cd "$script_dir/.." && pwd)"
repo_dir="$(cd "$config_dir/.." && pwd)"

# Secrets file. Supplies ENTERPRISE_AGENTGATEWAY_LICENSE_KEY and, optionally,
# OPENROUTER_API_KEY and the Vertex settings. It is parsed as data and never executed:
# only KEY=VALUE lines for the keys below are used, and nothing from it is ever printed.
# The Vertex settings may also come from the environment of this script. A line in the
# env file wins over the environment, including an empty one (KEY=), which switches
# that setting off.
env_file="$HOME/.config/agentgateway/env"
allowed_keys="ENTERPRISE_AGENTGATEWAY_LICENSE_KEY OPENROUTER_API_KEY SUBSCRIPTION_ROUTER_ALERT_WEBHOOK SUBSCRIPTION_ROUTER_ALERT_WEBHOOK_TOKEN VERTEX_CLAUDE_PROJECT VERTEX_GEMINI_PROJECT VERTEX_REGION MCP_TARGET_URL MCP_TARGET_NAME MCP_TARGETS_FILE"

refuse() {
  echo "run-agentgateway.sh: refusing to use $env_file: $1" >&2
  exit 1
}

file_mode() {
  if [[ "$OSTYPE" == darwin* ]]; then stat -f '%Lp' "$1"; else stat -c '%a' "$1"; fi
}

load_env_file() {
  local line key value mode
  [ -L "$env_file" ] && refuse "it is a symbolic link"
  [ -f "$env_file" ] || refuse "it is not a regular file"
  [ -O "$env_file" ] || refuse "it is not owned by the current user"
  mode="$(file_mode "$env_file")" || refuse "its permissions could not be read"
  case "$mode" in
    *00) ;;
    *) refuse "it is accessible to group or others (run: chmod 600 on it)" ;;
  esac

  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}" # leading whitespace
    line="${line%"${line##*[![:space:]]}"}" # trailing whitespace
    case "$line" in '' | '#'*) continue ;; esac
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      value="${BASH_REMATCH[2]}"
    else
      continue
    fi
    case " $allowed_keys " in *" $key "*) ;; *) continue ;; esac
    # Optional matching quotes around the value. The value is otherwise taken literally.
    if [ "${#value}" -ge 2 ]; then
      case "$value" in
        \"*\") value="${value#\"}"; value="${value%\"}" ;;
        \'*\') value="${value#\'}"; value="${value%\'}" ;;
      esac
    fi
    export "$key=$value"
  done < "$env_file"
}

if [ -e "$env_file" ] || [ -L "$env_file" ]; then
  load_env_file
fi

# Without an OpenRouter key, use the generated config that has no OpenRouter models or
# failover targets, so no prompt can leave the machine with a made-up key. No
# placeholder key is exported. With a key, agentgateway.yaml is used.
if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  unset OPENROUTER_API_KEY
  default_config="$config_dir/agentgateway.no-openrouter.yaml"
else
  default_config="$config_dir/agentgateway.yaml"
fi

# The Vertex project and region values are written into the YAML, so only letters,
# digits and . _ : - are allowed. Anything else is refused, and the value is not printed.
check_vertex_value() {
  local name="$1" value="${!1:-}" LC_ALL=C
  if [ -z "$value" ]; then
    unset "$name"
    return 0
  fi
  case "$value" in
    *[!A-Za-z0-9._:-]*)
      echo "run-agentgateway.sh: $name may only contain letters, digits and . _ : - (the value is not shown); refusing to render the config" >&2
      exit 1
      ;;
  esac
}
check_vertex_value VERTEX_CLAUDE_PROJECT
check_vertex_value VERTEX_GEMINI_PROJECT
check_vertex_value VERTEX_REGION

# replace_literal <text> <search> <replacement>: sets REPLY to <text> with every <search>
# replaced. Everything is taken literally, so a path may contain &, | or a backslash
# (no sed, and no pattern substitution whose replacement rules differ between bash versions).
replace_literal() {
  local rest="$1" search="$2" replacement="$3" out=""
  while [[ "$rest" == *"$search"* ]]; do
    out+="${rest%%"$search"*}$replacement"
    rest="${rest#*"$search"}"
  done
  REPLY="$out$rest"
}

# remove_models_using <text> <placeholder> <config file>: sets REPLY to <text> without
# the llm.models entries that use <placeholder>, and without the failover targets that
# point at those models. A text that does not use the placeholder comes out unchanged.
# The config is handled as text. It relies on the layout of the configs in this
# repository: entries of llm.models are separated by blank lines, and a failover target
# is a "- model: <name>" line followed by its "priority:" line. Comment lines directly
# above a removed entry go with it. A config that uses the placeholder in any other
# layout is refused.
remove_models_using() {
  local text="$1" marker="$2" file="$3" nl=$'\n'
  local line code out="" block="" name="" names=" " count=0 uses=0 skip=0 need_target=0
  local blank_re='^[[:space:]]*$'
  local name_re='^[[:space:]]+-[[:space:]]+name:[[:space:]]*([^[:space:]]+)[[:space:]]*$'
  local target_re='^[[:space:]]+-[[:space:]]+model:[[:space:]]*([^[:space:]]+)[[:space:]]*$'
  local priority_re='^[[:space:]]+priority:'
  local targets_re='^[[:space:]]*targets:[[:space:]]*$'
  local value_re=':[[:space:]]*([^[:space:]]+)[[:space:]]*$'

  REPLY="$text"
  [[ "$text" == *"$marker"* ]] || return 0

  # 1. Drop every blank-line-separated block that uses the placeholder outside a
  #    comment, together with the blank line that ends it.
  #    Within a block, lines above the entry stay (for example "models:"), except the
  #    comment lines directly above it: "before" holds the lines to keep and "comments"
  #    the comment lines that may still turn out to belong to the entry.
  local before="" comments=""
  while IFS= read -r line; do
    if [[ "$line" =~ $blank_re ]]; then
      if [ "$uses" = 1 ]; then
        if [ "$count" != 1 ]; then
          echo "run-agentgateway.sh: $file: $marker is not inside a single llm.models entry set off by blank lines, so that entry cannot be removed" >&2
          exit 1
        fi
        names+="$name "
        out+="$before"
      else
        out+="$before$comments$block$line$nl"
      fi
      before="" comments="" block="" uses=0 count=0
      continue
    fi
    code="${line%%#*}"
    if [[ "$code" =~ $name_re ]]; then
      name="${BASH_REMATCH[1]}"
      # A diagnostic pin has exactly one target. Omit it with its provider.
      case "$marker:$name" in
        __VERTEX_CLAUDE_PROJECT__:pin-gcp|__VERTEX_GEMINI_PROJECT__:pin-gcp-gemini) uses=1 ;;
      esac
      count=$((count + 1))
    fi
    if [ "$count" = 0 ]; then
      if [[ "$code" == *"$marker"* ]]; then
        uses=1 # outside an entry: refused when the block ends
      elif [[ "$code" =~ $blank_re ]]; then
        comments+="$line$nl"
      else
        before+="$comments$line$nl"
        comments=""
      fi
      continue
    fi
    block+="$line$nl"
    if [[ "$code" == *"$marker"* ]]; then uses=1; fi
  done <<< "$text$nl"
  # The placeholder appears in comments only: nothing to remove.
  [ "$names" != " " ] || return 0

  # 2. Drop the failover targets that point at a removed model, then check the result.
  text="$out" out=""
  while IFS= read -r line; do
    code="${line%%#*}"
    if [[ "$code" =~ $target_re ]] && [[ "$names" == *" ${BASH_REMATCH[1]} "* ]]; then
      skip=1
      continue
    fi
    if [ "$skip" = 1 ]; then
      skip=0
      if [[ "$code" =~ $priority_re ]]; then continue; fi
    fi
    if [[ "$code" =~ $value_re ]] && [[ "$names" == *" ${BASH_REMATCH[1]} "* ]]; then
      echo "run-agentgateway.sh: $file: a reference to the removed model ${BASH_REMATCH[1]} is left over" >&2
      exit 1
    fi
    if ! [[ "$code" =~ $blank_re ]]; then
      if [ "$need_target" = 1 ] && ! [[ "$code" =~ $target_re ]]; then
        echo "run-agentgateway.sh: $file: a virtual model would be left without failover targets" >&2
        exit 1
      fi
      need_target=0
      if [[ "$code" =~ $targets_re ]]; then need_target=1; fi
    fi
    out+="$line$nl"
  done <<< "$text"
  if [ "$need_target" = 1 ]; then
    echo "run-agentgateway.sh: $file: a virtual model would be left without failover targets" >&2
    exit 1
  fi
  while [[ "$out" == *"$nl" ]]; do out="${out%"$nl"}"; done
  REPLY="$out"
}

# render_vertex <text> <config file>: sets REPLY to <text> with the Vertex placeholders
# filled in, or with the Vertex models removed where no project is set.
render_vertex() {
  local file="$2"
  REPLY="$1"
  if [ -n "${VERTEX_CLAUDE_PROJECT:-}" ]; then
    replace_literal "$REPLY" "__VERTEX_CLAUDE_PROJECT__" "$VERTEX_CLAUDE_PROJECT"
  else
    remove_models_using "$REPLY" "__VERTEX_CLAUDE_PROJECT__" "$file"
  fi
  if [ -n "${VERTEX_GEMINI_PROJECT:-}" ]; then
    replace_literal "$REPLY" "__VERTEX_GEMINI_PROJECT__" "$VERTEX_GEMINI_PROJECT"
  else
    remove_models_using "$REPLY" "__VERTEX_GEMINI_PROJECT__" "$file"
  fi
  replace_literal "$REPLY" "__VERTEX_REGION__" "${VERTEX_REGION:-global}"
}

# render_config <source> <target>: writes <source> to <target> (mode 0600) with __HOME__
# and __REPO_DIR__ replaced and the Vertex placeholders handled (render_vertex). A
# source without placeholders comes out unchanged. The target is written beside its
# final name and moved into place, so it is never half-written.
render_config() {
  local source="$1" target="$2" text partial
  [ -f "$source" ] || { echo "run-agentgateway.sh: config file not found: $source" >&2; exit 1; }
  [ -r "$source" ] || { echo "run-agentgateway.sh: config file is not readable: $source" >&2; exit 1; }
  local runtime_home="$HOME" runtime_repo="$repo_dir" plugin="${AGW_PLUGIN_SO:-}"
  local bind_address=127.0.0.1 bridge_host="${BRIDGE_HOST:-127.0.0.1}"
  if "$container"; then
    runtime_home=/gateway
    runtime_repo=/repo
    bind_address="${BIND_ADDRESS:-0.0.0.0}"
    bridge_host="${BRIDGE_HOST:-host.docker.internal}"
  elif [[ "$OSTYPE" == darwin* ]]; then
    plugin=""
  fi
  if [[ ! "$bridge_host" =~ ^[a-zA-Z0-9._-]+$ || ! "$bind_address" =~ ^[0-9.]+$ ]]; then
    echo "Invalid bridge host or bind address" >&2
    exit 1
  fi
  if [[ -z "$plugin" ]]; then
    text="$(sed '/^    # BEGIN subscription-router$/,/^    # END subscription-router$/d' "$source")"
  else
    if [[ "$plugin" != /* || "$plugin" == *[[:cntrl:]]* || "$plugin" == *"'"* ]]; then
      echo "AGW_PLUGIN_SO must be an absolute path without quotes or control characters" >&2
      exit 1
    fi
    text="$(<"$source")"
  fi
  replace_literal "$text" "__PLUGIN_SO__" "$plugin"
  replace_literal "$REPLY" "__BRIDGE_HOST__" "$bridge_host"
  replace_literal "$REPLY" "__BIND_ADDRESS__" "$bind_address"
  replace_literal "$REPLY" "__HOME__" "$runtime_home"
  replace_literal "$REPLY" "__REPO_DIR__" "$runtime_repo"
  render_vertex "$REPLY" "$source"
  local mcp_targets="" mcp_file="${MCP_TARGETS_FILE:-$HOME/.config/agentgateway/mcp-targets.yaml}"
  if [[ -n "${MCP_TARGETS_FILE:-}" ]]; then
    mcp_file="${MCP_TARGETS_FILE/#~/$HOME}"
    [[ -f "$mcp_file" && -r "$mcp_file" && -s "$mcp_file" ]] || refuse "MCP_TARGETS_FILE ($mcp_file) is missing, unreadable or empty"
    mcp_targets="$(<"$mcp_file")"
  elif [[ -f "$mcp_file" && -r "$mcp_file" && -s "$mcp_file" ]]; then
    mcp_targets="$(<"$mcp_file")"
  elif [[ -n "${MCP_TARGET_URL:-}" ]]; then
    local raw_name="${MCP_TARGET_NAME:-remote}" raw_url="$MCP_TARGET_URL" nl=$'\n'
    [[ "$raw_name" != *"$nl"* && "$raw_url" != *"$nl"* ]] || refuse "MCP_TARGET_NAME and MCP_TARGET_URL must be single-line values"
    local q_name q_url dq='"'
    q_name="${raw_name//\\/\\\\}"
    q_name="${q_name//$dq/\\$dq}"
    q_url="${raw_url//\\/\\\\}"
    q_url="${q_url//$dq/\\$dq}"
    printf -v mcp_targets '    - name: "%s"\n      mcp:\n        host: "%s"' "$q_name" "$q_url"
  fi
  if [[ -n "$mcp_targets" ]]; then
    local mcp_block
    printf -v mcp_block 'mcp:\n  gateways:\n    - mcp\n  prefixMode: conditional\n  failureMode: failOpen\n  targets:\n%s' "$mcp_targets"
    replace_literal "$REPLY" "__MCP_BLOCK__" "$mcp_block"
  else
    REPLY="$(printf '%s\n' "$REPLY" | sed '/^# BEGIN mcp$/,/^# END mcp$/d' | cat -s)"
  fi
  partial="$target.partial.$$"
  printf '%s\n' "$REPLY" > "$partial"
  chmod 600 "$partial"
  mv -f "$partial" "$target"
}

source_config="${AGENTGATEWAY_CONFIG:-$default_config}"

if [ -n "$render_only" ]; then
  render_config "$source_config" "$render_only"
  echo "$render_only"
  exit 0
fi

# config.database points at a SQLite file in this directory, so make sure it exists.
mkdir -p "$HOME/.config/agentgateway"

# The rendered config lives in a private directory and is rewritten on every start.
runtime_dir="$HOME/.config/agentgateway/run"
runtime_config="$runtime_dir/agentgateway.runtime.yaml"
mkdir -p "$runtime_dir"
chmod 700 "$runtime_dir"
render_config "$source_config" "$runtime_config"

exec "${AGENTGATEWAY_BIN:-$HOME/.agentgateway/bin/agentgateway}" -f "$runtime_config"
