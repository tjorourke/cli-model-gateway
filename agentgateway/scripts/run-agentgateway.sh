#!/usr/bin/env bash
# Starts Solo Enterprise for agentgateway for the launchd agent
# local.subscription-model-gateway.agentgateway.
#
# The configs in this repository use the placeholders __HOME__ and __REPO_DIR__ in place
# of absolute paths. This script renders the chosen config into a private runtime file
# with the real paths and passes that file to agentgateway.
#
#   run-agentgateway.sh                        render, then start agentgateway
#   run-agentgateway.sh --render-only <file>   render the chosen config into <file> and exit
set -euo pipefail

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
# OPENROUTER_API_KEY. It is parsed as data and never executed: only KEY=VALUE lines
# for the keys below are used, and nothing from it is ever printed.
env_file="$HOME/.config/agentgateway/env"
allowed_keys="ENTERPRISE_AGENTGATEWAY_LICENSE_KEY OPENROUTER_API_KEY"

refuse() {
  echo "run-agentgateway.sh: refusing to use $env_file: $1" >&2
  exit 1
}

file_mode() {
  stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"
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

# render_config <source> <target>: writes <source> to <target> (mode 0600) with __HOME__
# and __REPO_DIR__ replaced. A source without placeholders comes out unchanged. The
# target is written beside its final name and moved into place, so it is never half-written.
render_config() {
  local source="$1" target="$2" text partial
  [ -f "$source" ] || { echo "run-agentgateway.sh: config file not found: $source" >&2; exit 1; }
  [ -r "$source" ] || { echo "run-agentgateway.sh: config file is not readable: $source" >&2; exit 1; }
  text="$(<"$source")"
  replace_literal "$text" "__HOME__" "$HOME"
  replace_literal "$REPLY" "__REPO_DIR__" "$repo_dir"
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
