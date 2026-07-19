#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}
source_dir=${1:-}
confirmation=${2:-}

if [ -z "$source_dir" ] || [ "$confirmation" != "--confirm" ]; then
  printf 'Usage: %s BACKUP_DIRECTORY --confirm\n' "$0" >&2
  exit 2
fi
if [ ! -f "$env_file" ]; then
  printf 'Missing %s; run scripts/bootstrap.sh first.\n' "$env_file" >&2
  exit 1
fi

set -a
# bootstrap.sh emits only shell-safe assignments.
. "$env_file"
set +a

case ${COMPOSE_PROJECT_NAME:-} in
  auto-cut-*) ;;
  *) printf 'Refusing restore for a non-local Compose project name.\n' >&2; exit 1 ;;
esac

for required in manifest.txt postgres.dump redis.rdb SHA256SUMS; do
  if [ ! -f "$source_dir/$required" ]; then
    printf 'Missing backup artifact: %s\n' "$source_dir/$required" >&2
    exit 1
  fi
done
if [ ! -d "$source_dir/minio" ]; then
  printf 'Missing backup artifact directory: %s\n' "$source_dir/minio" >&2
  exit 1
fi

if ! (cd "$source_dir" && sha256sum --check --strict --status SHA256SUMS); then
  printf 'Backup checksum verification failed.\n' >&2
  exit 1
fi

manifest_project=$(sed -n 's/^compose_project=//p' "$source_dir/manifest.txt")
manifest_bucket=$(sed -n 's/^object_bucket=//p' "$source_dir/manifest.txt")
if [ "$manifest_project" != "$COMPOSE_PROJECT_NAME" ]; then
  printf 'Backup project does not match the local restore target.\n' >&2
  exit 1
fi
if [ "$manifest_bucket" != "${OBJECT_BUCKET:-autocut}" ]; then
  printf 'Backup bucket does not match the local restore target.\n' >&2
  exit 1
fi

compose() {
  docker compose --env-file "$env_file" -f "$compose_file" "$@"
}

active_writers=$(compose --profile application ps --status running --status restarting --services control-plane media-worker)
if [ -n "$active_writers" ]; then
  printf 'Refusing restore while application writers are running.\n' >&2
  exit 1
fi
if [ -f "$source_dir/new-api-postgres.dump" ]; then
  gateway_writers=$(compose --profile gateway ps --status running --status restarting --services new-api gateway-adapter)
  if [ -n "$gateway_writers" ]; then
    printf 'Refusing gateway database restore while gateway writers are running.\n' >&2
    exit 1
  fi
fi

compose up -d --wait postgres minio minio-init
compose exec -T postgres pg_restore \
  --username "${AUTOCUT_DB_USER:-autocut}" \
  --dbname "${AUTOCUT_DB_NAME:-autocut}" \
  --clean --if-exists --no-owner --no-privileges --exit-on-error < "$source_dir/postgres.dump"

compose stop redis >/dev/null 2>&1 || true
redis_volume=${COMPOSE_PROJECT_NAME:-auto-cut-local}-redis-data
redis_image=${REDIS_IMAGE:-redis:7.4.0-alpine3.20}
docker run --rm \
  --volume "$redis_volume:/data" \
  --volume "$source_dir:/backup:ro" \
  "$redis_image" sh -ec '
    find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    cp /backup/redis.rdb /data/dump.rdb
    chown redis:redis /data/dump.rdb
    chmod 600 /data/dump.rdb
  '
compose up -d --wait redis

compose run --rm --no-deps \
  --volume "$source_dir/minio:/backup:ro" \
  --entrypoint /bin/sh minio-init -ec '
    user=$(cat /run/secrets/minio_root_user)
    password=$(cat /run/secrets/minio_root_password)
    mc alias set local http://minio:9000 "$user" "$password" >/dev/null
    mc mb --ignore-existing "local/${OBJECT_BUCKET:-autocut}" >/dev/null
    mc mirror --overwrite --remove /backup "local/${OBJECT_BUCKET:-autocut}" >/dev/null
    mc anonymous set none "local/${OBJECT_BUCKET:-autocut}" >/dev/null
  '

if [ -f "$source_dir/new-api-postgres.dump" ]; then
  compose --profile gateway up -d --wait new-api-postgres
  compose --profile gateway exec -T new-api-postgres pg_restore \
    --username "${NEW_API_DB_USER:-newapi}" \
    --dbname "${NEW_API_DB_NAME:-newapi}" \
    --clean --if-exists --no-owner --no-privileges --exit-on-error < "$source_dir/new-api-postgres.dump"
fi

printf 'Restore completed from: %s\n' "$source_dir"
