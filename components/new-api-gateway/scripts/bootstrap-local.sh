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

generate_secret() {
  path="$secrets_dir/$1"
  if [ ! -s "$path" ]; then
    openssl rand -hex 32 > "$path"
  fi
  chmod 600 "$path"
}

generate_secret new_api_db_password
generate_secret new_api_session_secret
generate_secret worker_gateway_token
generate_secret agnes_channel_key
generate_secret agnes_video_api_key

echo "Generated local synthetic secrets under $secrets_dir."
echo "New API relay/admin tokens are intentionally not generated; provision registered local tokens explicitly with mode 0600."
