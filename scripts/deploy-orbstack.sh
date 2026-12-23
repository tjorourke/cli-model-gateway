#!/usr/bin/env bash
# Start OrbStack and select its Docker context before running this script.
# Stop any native gateway first. Both deployments share ports and data.db.
set -euo pipefail
umask 077
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$HOME/.config/agentgateway"
if [[ ! -f "$dir/env" ]]; then
  echo "Create $dir/env with mode 600 and ENTERPRISE_AGENTGATEWAY_LICENSE_KEY before deploying." >&2
  exit 1
fi
mkdir -p "$dir/run"
AGW_UID="$(id -u)"
AGW_GID="$(id -g)"
export AGW_UID AGW_GID
# Match the container's env_file even if the invoking shell exports a key.
unset OPENROUTER_API_KEY VERTEX_CLAUDE_PROJECT VERTEX_GEMINI_PROJECT VERTEX_REGION
export BRIDGE_HOST=host.docker.internal BIND_ADDRESS=0.0.0.0
"$root/agentgateway/scripts/run-agentgateway.sh" --render-container "$dir/run/container.yaml"

compose=(docker compose --env-file "$dir/env" -f "$root/agentgateway/docker-compose.yml")
adc="$HOME/.config/gcloud/application_default_credentials.json"
if [[ -f "$adc" && -r "$adc" ]]; then
  compose+=(-f "$root/agentgateway/docker-compose.gcloud.yml")
  echo "Mounting the gcloud directory read-only."
else
  echo "Skipping the gcloud mount (no readable credentials file)."
fi
"${compose[@]}" run --rm --no-deps agentgateway --validate-only -f /gateway/.config/agentgateway/run/container.yaml
"${compose[@]}" up -d --force-recreate agentgateway
for ((attempt=0; attempt<30; attempt++)); do
  if curl --noproxy '*' --silent --fail --max-time 2 http://127.0.0.1:18790/v1/models >/dev/null; then
    echo "agentgateway is ready on http://127.0.0.1:18790"
    exit 0
  fi
  sleep 1
done
echo "agentgateway did not become ready. Inspect the agentgateway container logs." >&2
exit 1
