#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}
destination=${1:-"$component_dir/.runtime/backups/$(date -u +%Y%m%dT%H%M%SZ)"}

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
  *) printf 'Refusing backup for a non-local Compose project name.\n' >&2; exit 1 ;;
esac

if [ -d "$destination" ] && [ -n "$(find "$destination" -mindepth 1 -print -quit)" ]; then
  printf 'Refusing to overwrite non-empty backup directory: %s\n' "$destination" >&2
  exit 1
fi

umask 077
mkdir -p "$destination/minio"

compose() {
  docker compose --env-file "$env_file" -f "$compose_file" "$@"
}

running_services=$(compose ps --status running --services)
for service in postgres redis minio; do
  case "
$running_services
" in
    *"
$service
"*) ;;
    *) printf 'Required service %s is not running.\n' "$service" >&2; exit 1 ;;
  esac
done

compose exec -T postgres pg_dump \
  --username "${AUTOCUT_DB_USER:-autocut}" \
  --dbname "${AUTOCUT_DB_NAME:-autocut}" \
  --format custom \
  --no-owner \
  --no-acl > "$destination/postgres.dump"

compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli --rdb /tmp/auto-cut-backup.rdb >/dev/null'
compose cp redis:/tmp/auto-cut-backup.rdb "$destination/redis.rdb" >/dev/null
compose exec -T redis rm -f /tmp/auto-cut-backup.rdb

compose run --rm --no-deps \
  --volume "$destination/minio:/backup" \
  --entrypoint /bin/sh minio-init -ec '
    user=$(cat /run/secrets/minio_root_user)
    password=$(cat /run/secrets/minio_root_password)
    mc alias set local http://minio:9000 "$user" "$password" >/dev/null
    mc mirror --overwrite "local/${OBJECT_BUCKET:-autocut}" /backup >/dev/null
  '

case "
$running_services
" in
  *"
new-api-postgres
"*)
    compose --profile gateway exec -T new-api-postgres pg_dump \
      --username "${NEW_API_DB_USER:-newapi}" \
      --dbname "${NEW_API_DB_NAME:-newapi}" \
      --format custom \
      --no-owner \
      --no-acl > "$destination/new-api-postgres.dump"
    ;;
esac

{
  printf 'format_version=1\n'
  printf 'created_at_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'compose_project=%s\n' "$COMPOSE_PROJECT_NAME"
  printf 'object_bucket=%s\n' "${OBJECT_BUCKET:-autocut}"
} > "$destination/manifest.txt"

(
  cd "$destination"
  find . -type f ! -name SHA256SUMS -print0 \
    | LC_ALL=C sort -z \
    | xargs -0 sha256sum > SHA256SUMS
)

printf 'Backup completed: %s\n' "$destination"
