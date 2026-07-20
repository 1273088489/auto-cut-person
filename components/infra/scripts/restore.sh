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
manifest_format=$(sed -n 's/^format_version=//p' "$source_dir/manifest.txt")
manifest_quiesced=$(sed -n 's/^writers_quiesced=//p' "$source_dir/manifest.txt")
if [ "$manifest_format" != "2" ] || [ "$manifest_quiesced" != "true" ]; then
  printf 'Backup manifest lacks clean recovery and quiesce evidence.\n' >&2
  exit 1
fi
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

ENV_FILE="$env_file" "$component_dir/scripts/quiesce.sh"

compose up -d --wait postgres minio minio-init
compose exec -T postgres psql \
  --username "${AUTOCUT_DB_USER:-autocut}" \
  --dbname "${AUTOCUT_DB_NAME:-autocut}" \
  --set ON_ERROR_STOP=1 \
  --command 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;' >/dev/null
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
docker run --rm \
  --volume "$redis_volume:/data" \
  --entrypoint /bin/sh \
  "$redis_image" -ec '
    if command -v su-exec >/dev/null 2>&1; then
      su-exec redis redis-server --dir /data --dbfilename dump.rdb --appendonly no --daemonize yes
    else
      gosu redis redis-server --dir /data --dbfilename dump.rdb --appendonly no --daemonize yes
    fi
    until redis-cli ping >/dev/null 2>&1; do sleep 1; done
    redis-cli CONFIG SET appendonly yes >/dev/null
    until [ "$(redis-cli --raw INFO persistence | sed -n "s/^aof_rewrite_in_progress://p" | tr -d "\r")" = 0 ]; do sleep 1; done
    redis-cli shutdown nosave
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
  compose --profile gateway exec -T new-api-postgres psql \
    --username "${NEW_API_DB_USER:-newapi}" \
    --dbname "${NEW_API_DB_NAME:-newapi}" \
    --set ON_ERROR_STOP=1 \
    --command 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;' >/dev/null
  compose --profile gateway exec -T new-api-postgres pg_restore \
    --username "${NEW_API_DB_USER:-newapi}" \
    --dbname "${NEW_API_DB_NAME:-newapi}" \
    --clean --if-exists --no-owner --no-privileges --exit-on-error < "$source_dir/new-api-postgres.dump"
fi

compose exec -T postgres psql --username "${AUTOCUT_DB_USER:-autocut}" \
  --dbname "${AUTOCUT_DB_NAME:-autocut}" --tuples-only --no-align --command 'SELECT 1;' | grep -q '^1$'
compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli ping' | grep -q '^PONG$'
compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  mc stat "local/${OBJECT_BUCKET:-autocut}" >/dev/null
'

printf 'Restore completed from: %s\n' "$source_dir"
