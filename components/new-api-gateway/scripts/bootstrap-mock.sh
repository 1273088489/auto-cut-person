#!/bin/sh
set -eu

component_dir="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
runtime_dir="$component_dir/.runtime"
default_secrets_dir="$runtime_dir/secrets"
secrets_dir="${SECRETS_DIR:-$default_secrets_dir}"
umask 077
mkdir -p "$secrets_dir"
chmod 700 "$secrets_dir"
if [ "$secrets_dir" = "$default_secrets_dir" ]; then
  chmod 700 "$runtime_dir"
fi

path="$secrets_dir/new_api_gateway_token"
if [ ! -s "$path" ]; then
  openssl rand -hex 32 > "$path"
fi
chmod 600 "$path"

echo "Generated a mock-only New API token under $secrets_dir."
echo "Do not reuse this unregistered token with a real New API runtime."
