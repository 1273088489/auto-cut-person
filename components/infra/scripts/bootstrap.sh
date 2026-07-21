#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
runtime_dir=${RUNTIME_DIR:-"$component_dir/.runtime"}
secrets_dir="$runtime_dir/secrets"
env_file=${ENV_FILE:-"$component_dir/.env"}
renderer_toolchain_dir=${RENDERER_TOOLCHAIN_DIR:-"$runtime_dir/toolchains"}

umask 077
mkdir -p "$secrets_dir" "$renderer_toolchain_dir"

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
write_secret "$secrets_dir/object_store_worker_access_key" "worker$(random_hex 8)"
write_secret "$secrets_dir/object_store_worker_secret_key" "$(random_hex 24)"
write_secret "$secrets_dir/new_api_db_password" "$(random_hex 24)"
write_secret "$secrets_dir/new_api_session_secret" "$(random_hex 32)"
write_secret "$secrets_dir/worker_gateway_token" "local-worker-$(random_hex 24)"
write_secret "$secrets_dir/new_api_gateway_token" "local-new-api-$(random_hex 24)"
write_secret "$secrets_dir/control_plane_worker_token" "local-control-worker-$(random_hex 24)"
write_secret "$secrets_dir/control_plane_renderer_token" "local-control-renderer-$(random_hex 24)"
# Compose file-backed secrets retain host mode; the fixed renderer UID needs read access.
chmod 644 "$secrets_dir/control_plane_renderer_token"
write_secret "$secrets_dir/agnes_webhook_secret" "local-webhook-$(random_hex 24)"
write_secret "$secrets_dir/synthetic_deepseek_api_key" "disabled-deepseek-$(random_hex 24)"
write_secret "$secrets_dir/synthetic_provider_token" "synthetic-provider-$(random_hex 24)"
write_secret "$secrets_dir/web_session_token" "local-session-$(random_hex 24)"

generate_synthetic_provider_tls() {
  ca_cert="$secrets_dir/synthetic_provider_ca.pem"
  server_cert="$secrets_dir/synthetic_provider_cert.pem"
  server_key="$secrets_dir/synthetic_provider_key.pem"
  object_cert="$secrets_dir/object_gateway_cert.pem"
  object_key="$secrets_dir/object_gateway_key.pem"
  if [ -s "$ca_cert" ] && [ -s "$server_cert" ] && [ -s "$server_key" ] && [ -s "$object_cert" ] && [ -s "$object_key" ]; then
    return
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    printf 'OpenSSL is required to generate the local synthetic Provider certificate.\n' >&2
    exit 1
  fi
  tls_tmp=$(mktemp -d "$runtime_dir/synthetic-provider-tls.XXXXXX")
  cleanup_tls_tmp() { rm -rf "$tls_tmp"; }
  trap cleanup_tls_tmp EXIT HUP INT TERM
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -sha256 \
    -subj '/CN=AUTO-cut NXT-012 synthetic CA' \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$tls_tmp/ca.key" -out "$tls_tmp/ca.pem" >/dev/null 2>&1
  openssl req -newkey rsa:2048 -nodes -sha256 \
    -subj '/CN=provider.invalid' \
    -keyout "$tls_tmp/server.key" -out "$tls_tmp/server.csr" >/dev/null 2>&1
  printf '%s\n' \
    'basicConstraints=critical,CA:FALSE' \
    'keyUsage=critical,digitalSignature,keyEncipherment' \
    'extendedKeyUsage=serverAuth' \
    'subjectAltName=DNS:provider.invalid' > "$tls_tmp/server.ext"
  openssl x509 -req -days 2 -sha256 \
    -in "$tls_tmp/server.csr" -CA "$tls_tmp/ca.pem" -CAkey "$tls_tmp/ca.key" \
    -CAcreateserial -extfile "$tls_tmp/server.ext" -out "$tls_tmp/server.pem" >/dev/null 2>&1
  openssl req -newkey rsa:2048 -nodes -sha256 \
    -subj '/CN=127.0.0.1' \
    -keyout "$tls_tmp/object.key" -out "$tls_tmp/object.csr" >/dev/null 2>&1
  printf '%s\n' \
    'basicConstraints=critical,CA:FALSE' \
    'keyUsage=critical,digitalSignature,keyEncipherment' \
    'extendedKeyUsage=serverAuth' \
    'subjectAltName=IP:127.0.0.1,DNS:localhost' > "$tls_tmp/object.ext"
  openssl x509 -req -days 2 -sha256 \
    -in "$tls_tmp/object.csr" -CA "$tls_tmp/ca.pem" -CAkey "$tls_tmp/ca.key" \
    -CAcreateserial -extfile "$tls_tmp/object.ext" -out "$tls_tmp/object.pem" >/dev/null 2>&1
  chmod 644 "$tls_tmp/ca.pem" "$tls_tmp/server.pem" "$tls_tmp/object.pem"
  chmod 600 "$tls_tmp/server.key" "$tls_tmp/object.key"
  mv "$tls_tmp/ca.pem" "$ca_cert"
  mv "$tls_tmp/server.pem" "$server_cert"
  mv "$tls_tmp/server.key" "$server_key"
  mv "$tls_tmp/object.pem" "$object_cert"
  mv "$tls_tmp/object.key" "$object_key"
  rm -rf "$tls_tmp"
  trap - EXIT HUP INT TERM
}

generate_synthetic_provider_tls

node - "$secrets_dir/control_plane_auth.json" "$secrets_dir/web_session_token" "$secrets_dir/control_plane_worker_token" "$secrets_dir/control_plane_renderer_token" <<'NODE'
const fs = require("node:fs");
const [authPath, webPath, workerPath, rendererPath] = process.argv.slice(2);
let source = { tokens: [] };
if (fs.existsSync(authPath)) source = JSON.parse(fs.readFileSync(authPath, "utf8"));
if (!source || !Array.isArray(source.tokens)) throw new Error("control_plane_auth.json must contain a tokens array");
const desired = [
  { token: fs.readFileSync(webPath, "utf8").trim(), principal: { subject_id: "local-synthetic-user", subject_type: "user", memberships: [] } },
  { token: fs.readFileSync(workerPath, "utf8").trim(), principal: { subject_id: "media-worker-local", subject_type: "service", memberships: [] } },
  { token: fs.readFileSync(rendererPath, "utf8").trim(), principal: { subject_id: "renderer-local", subject_type: "service", memberships: [] } }
];
for (const entry of desired) {
  const index = source.tokens.findIndex((candidate) => candidate?.principal?.subject_id === entry.principal.subject_id);
  if (index === -1) source.tokens.push(entry); else source.tokens[index] = entry;
}
fs.writeFileSync(authPath, `${JSON.stringify(source)}\n`, { mode: 0o600 });
fs.chmodSync(authPath, 0o600);
NODE

if [ ! -e "$env_file" ]; then
  cat > "$env_file" <<EOF
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-auto-cut-local}
SECRETS_DIR=$secrets_dir
POSTGRES_IMAGE=postgres:16.4-alpine3.20
REDIS_IMAGE=redis:7.4.0-alpine3.20
MINIO_IMAGE=minio/minio:RELEASE.2024-08-29T01-40-52Z
MINIO_MC_IMAGE=minio/mc:RELEASE.2024-08-26T10-49-58Z
NEW_API_IMAGE=calciumion/new-api:v0.8.4.2@sha256:12c9737a7359a6f275b8b1c019bdb1f90f206bb85f8d74004efa4a7effe332ea
GATEWAY_ADAPTER_IMAGE=auto-cut/new-api-gateway-adapter:local
EGRESS_PROXY_IMAGE=auto-cut/egress-proxy:local
CONTROL_PLANE_IMAGE=auto-cut/control-plane:local
MEDIA_WORKER_IMAGE=auto-cut/media-worker:local
RENDERER_IMAGE=auto-cut/renderer:local
RENDERER_TOOLCHAIN_DIR=$renderer_toolchain_dir
WEB_IMAGE=auto-cut/web:local
SYNTHETIC_PROVIDER_IMAGE=auto-cut/synthetic-provider:local
AUTOCUT_DB_NAME=autocut
AUTOCUT_DB_USER=autocut
NEW_API_DB_NAME=newapi
NEW_API_DB_USER=newapi
OBJECT_BUCKET=autocut
MINIO_API_PORT=${MINIO_API_PORT:-9000}
MINIO_CONSOLE_PORT=${MINIO_CONSOLE_PORT:-9001}
POSTGRES_PORT=${POSTGRES_PORT:-5432}
REDIS_PORT=${REDIS_PORT:-6379}
OBJECT_GATEWAY_PORT=${OBJECT_GATEWAY_PORT:-9443}
OBJECT_STORE_PUBLIC_ENDPOINT=https://127.0.0.1:${OBJECT_GATEWAY_PORT:-9443}
# Web origin allowed to PUT signed upload URLs directly to the object gateway.
OBJECT_GATEWAY_CORS_ORIGINS=http://127.0.0.1:${WEB_PORT:-4173}
GATEWAY_ADAPTER_PORT=${GATEWAY_ADAPTER_PORT:-3080}
CONTROL_PLANE_PORT=${CONTROL_PLANE_PORT:-3000}
MEDIA_WORKER_PORT=${MEDIA_WORKER_PORT:-3001}
WEB_PORT=${WEB_PORT:-4173}
LOCAL_UID=$(id -u)
LOCAL_GID=$(id -g)
GATEWAY_UPSTREAM_TIMEOUT_SECONDS=15
AGNES_VIDEO_BASE_URL=https://provider.invalid
SYNTHETIC_PROVIDER_IP=${SYNTHETIC_PROVIDER_IP:-11.254.0.10}
SYNTHETIC_PROVIDER_SUBNET=${SYNTHETIC_PROVIDER_SUBNET:-11.254.0.0/24}
EOF
  chmod 600 "$env_file"
fi

printf 'Local runtime configuration is ready under %s.\n' "$runtime_dir"
printf 'Credential values were not printed.\n'
