#!/usr/bin/env bash
# Starts Solo Enterprise for agentgateway for the launchd agent com.tomorourke.agentgateway-cli.
set -euo pipefail

# Secrets file. Supplies ENTERPRISE_AGENTGATEWAY_LICENSE_KEY and, optionally,
# OPENROUTER_API_KEY. It is sourced silently: nothing from it is printed.
env_file="$HOME/.config/agentgateway/env"
if [ -f "$env_file" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
fi

# agentgateway.yaml references $OPENROUTER_API_KEY, so give it a placeholder
# until a real key is configured. The bridge models work without it.
if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  export OPENROUTER_API_KEY="placeholder-not-configured"
fi

# config.database points at a SQLite file in this directory, so make sure it exists.
mkdir -p "$HOME/.config/agentgateway"

exec "${AGENTGATEWAY_BIN:-$HOME/.agentgateway/bin/agentgateway}" -f "${AGENTGATEWAY_CONFIG:-$HOME/code/cli-openai-bridge/agentgateway.yaml}"
