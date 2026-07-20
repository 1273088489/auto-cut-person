#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}

if [ ! -f "$env_file" ]; then
  printf 'Missing %s; run scripts/bootstrap.sh first.\n' "$env_file" >&2
  exit 1
fi

compose() {
  docker compose --env-file "$env_file" -f "$compose_file" \
    --profile application --profile gateway "$@"
}

compose stop --timeout "${QUIESCE_TIMEOUT_SECONDS:-15}" \
  web renderer media-worker control-plane gateway-adapter new-api >/dev/null

active=$(compose ps --status running --status restarting --status paused --services \
  web renderer media-worker control-plane gateway-adapter new-api)
if [ -n "$active" ]; then
  printf 'Writer quiesce failed; restore/backup will not continue.\n' >&2
  exit 1
fi

printf 'Application and gateway writers are quiesced.\n'
