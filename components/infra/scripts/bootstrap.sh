#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
runtime_dir=${RUNTIME_DIR:-"$component_dir/.runtime"}
secrets_dir="$runtime_dir/secrets"
env_file=${ENV_FILE:-"$component_dir/.env"}

umask 077
mkdir -p "$secrets_dir"

random_hex() {
  bytes=$1
  od -An -N "$bytes" -tx1 /dev/urandom | tr -d ' \n'
}

write_secret() {
  path=$1
  value=$2
  if [ ! -e "$path" ]; then
    printf '%s\n' "$value" > "$path"
    chmod 600 "$path"
  fi
}

write_secret "$secrets_dir/postgres_password" "$(random_hex 24)"
write_secret "$secrets_dir/redis_password" "$(random_hex 24)"
write_secret "$secrets_dir/minio_root_user" "local$(random_hex 8)"
write_secret "$secrets_dir/minio_root_password" "$(random_hex 24)"
write_secret "$secrets_dir/new_api_db_password" "$(random_hex 24)"

if [ ! -e "$env_file" ]; then
  new_api_db_password=$(tr -d '\r\n' < "$secrets_dir/new_api_db_password")
  cat > "$env_file" <<EOF
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-auto-cut-local}
SECRETS_DIR=$secrets_dir
POSTGRES_IMAGE=postgres:16.4-alpine3.20
REDIS_IMAGE=redis:7.4.0-alpine3.20
MINIO_IMAGE=minio/minio:RELEASE.2024-08-29T01-40-52Z
MINIO_MC_IMAGE=minio/mc:RELEASE.2024-08-26T10-49-58Z
NEW_API_IMAGE=calciumion/new-api:v0.8.4
CONTROL_PLANE_IMAGE=auto-cut/control-plane:local
MEDIA_WORKER_IMAGE=auto-cut/media-worker:local
AUTOCUT_DB_NAME=autocut
AUTOCUT_DB_USER=autocut
NEW_API_DB_NAME=newapi
NEW_API_DB_USER=newapi
OBJECT_BUCKET=autocut
MINIO_API_PORT=${MINIO_API_PORT:-9000}
MINIO_CONSOLE_PORT=${MINIO_CONSOLE_PORT:-9001}
NEW_API_PORT=${NEW_API_PORT:-3000}
NEW_API_DB_PASSWORD=$new_api_db_password
NEW_API_SESSION_SECRET=$(random_hex 32)
AGNES_API_BASE_URL=https://provider.invalid
AGNES_API_KEY=disabled-$(random_hex 16)
EOF
  chmod 600 "$env_file"
fi

printf 'Local runtime configuration is ready under %s.\n' "$runtime_dir"
printf 'Credential values were not printed.\n'
