#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
runtime_dir=${RUNTIME_DIR:-"$component_dir/.runtime"}
secrets_dir=${REAL_PROVIDER_SECRETS_DIR:-"$runtime_dir/real-provider-secrets"}
guide="$secrets_dir/README"

umask 077
mkdir -p "$secrets_dir"
if [ ! -e "$guide" ]; then
  printf '%s\n' \
    'Place operator-provisioned deepseek_api_key and agnes_video_api_key files here.' \
    'Each key file must be mode 0600. This bootstrap never creates, reads, or overwrites key files.' \
    'Set REAL_PROVIDER_SECRETS_DIR to this directory and configure AGNES_RESULT_ALLOWED_HOSTS before using compose.real-provider.yaml.' \
    > "$guide"
  chmod 600 "$guide"
fi

printf 'Real-provider secret directory prepared without reading or generating key material.\n'
