#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
runtime_dir=${RUNTIME_DIR:-"$component_dir/.runtime"}
secrets_dir=${REAL_PROVIDER_SECRETS_DIR:-"$runtime_dir/real-provider-secrets"}

for name in deepseek_api_key agnes_video_api_key; do
  file="$secrets_dir/$name"
  if [ ! -f "$file" ] || [ "$(stat -c '%a' "$file")" != 600 ]; then
    printf 'Real Provider key files must exist and have mode 0600.\n' >&2
    exit 1
  fi
done

printf 'Real Provider key file presence and permissions verified without reading content.\n'
