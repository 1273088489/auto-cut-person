#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
repo_dir=$(CDPATH= cd -- "$component_dir/../.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}
runtime=${1:-}

for script in "$component_dir"/scripts/*.sh; do
  sh -n "$script"
done

PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover \
  -s "$component_dir/egress-proxy" -p 'test*.py' -v
for source in "$component_dir/egress-proxy/proxy.py" "$component_dir/egress-proxy/runtime_smoke.py"; do
  python3 -c 'from pathlib import Path; compile(Path(__import__("sys").argv[1]).read_text(), __import__("sys").argv[1], "exec")' \
    "$source"
done

if awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/ && length($2) != 0 { found=1 } END { exit !found }' \
  "$component_dir/.env.example"; then
  printf '.env.example must not contain non-empty assignments.\n' >&2
  exit 1
fi

credential_pattern='(-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,})'
if (
  cd "$repo_dir"
  git ls-files -z --cached --others --exclude-standard -- components/infra \
    | xargs -0 -r grep -IlE "$credential_pattern"
) >/dev/null; then
  printf 'Potential credential value found in infrastructure files.\n' >&2
  exit 1
fi

if [ ! -f "$env_file" ]; then
  "$component_dir/scripts/bootstrap.sh"
fi

docker compose --env-file "$env_file" -f "$compose_file" config --quiet
docker compose --env-file "$env_file" -f "$compose_file" --profile gateway config --quiet
docker compose --env-file "$env_file" -f "$compose_file" --profile application config --quiet
docker compose --env-file "$env_file" -f "$compose_file" \
  --profile gateway --profile application config --quiet

rendered_compose=$(mktemp "${TMPDIR:-/tmp}/auto-cut-compose-policy.XXXXXX")
cleanup_static() {
  rm -f "$rendered_compose"
}
trap cleanup_static EXIT HUP INT TERM
docker compose --env-file "$env_file" -f "$compose_file" \
  --profile gateway --profile application config --format json > "$rendered_compose"
python3 "$component_dir/scripts/check-compose.py" < "$rendered_compose"
rm -f "$rendered_compose"
trap - EXIT HUP INT TERM

printf 'Static infrastructure verification passed.\n'

if [ "$runtime" != "--runtime" ]; then
  exit 0
fi

PYTHONDONTWRITEBYTECODE=1 python3 "$component_dir/egress-proxy/runtime_smoke.py"

verification_id="auto-cut-infra-verify-$$"
verification_root=${TMPDIR:-/tmp}/$verification_id
verification_env="$verification_root/.env"

cleanup() {
  if [ -f "$verification_env" ]; then
    docker compose --env-file "$verification_env" -f "$compose_file" \
      down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  case $verification_root in
    "${TMPDIR:-/tmp}"/auto-cut-infra-verify-*) rm -rf "$verification_root" ;;
  esac
}
trap cleanup EXIT HUP INT TERM

COMPOSE_PROJECT_NAME="$verification_id" \
MINIO_API_PORT=0 \
MINIO_CONSOLE_PORT=0 \
RUNTIME_DIR="$verification_root/runtime" \
ENV_FILE="$verification_env" \
  "$component_dir/scripts/bootstrap.sh" >/dev/null

export ENV_FILE="$verification_env"
set -a
. "$verification_env"
set +a

compose() {
  docker compose --env-file "$env_file" -f "$compose_file" "$@"
}

env_file="$verification_env"
backup_dir="$verification_root/backup"
compose up -d --wait

compose exec -T postgres psql \
  --username "$AUTOCUT_DB_USER" \
  --dbname "$AUTOCUT_DB_NAME" \
  --command 'CREATE TABLE IF NOT EXISTS infra_restore_probe (value text PRIMARY KEY);' \
  --command "INSERT INTO infra_restore_probe(value) VALUES ('before-backup') ON CONFLICT DO NOTHING;" >/dev/null
compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli SET infra-restore-probe before-backup >/dev/null'
compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  printf before-backup | mc pipe "local/${OBJECT_BUCKET:-autocut}/infra-restore-probe.txt" >/dev/null
'

"$component_dir/scripts/backup.sh" "$backup_dir"

compose exec -T postgres psql \
  --username "$AUTOCUT_DB_USER" \
  --dbname "$AUTOCUT_DB_NAME" \
  --command "UPDATE infra_restore_probe SET value = 'after-backup';" >/dev/null
compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli SET infra-restore-probe after-backup >/dev/null'
compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  printf after-backup | mc pipe "local/${OBJECT_BUCKET:-autocut}/infra-restore-probe.txt" >/dev/null
'

"$component_dir/scripts/restore.sh" "$backup_dir" --confirm

postgres_value=$(compose exec -T postgres psql \
  --username "$AUTOCUT_DB_USER" \
  --dbname "$AUTOCUT_DB_NAME" \
  --tuples-only --no-align \
  --command 'SELECT value FROM infra_restore_probe;')
redis_value=$(compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli --raw GET infra-restore-probe')
minio_value=$(compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  mc cat "local/${OBJECT_BUCKET:-autocut}/infra-restore-probe.txt"
')

test "$postgres_value" = "before-backup"
test "$redis_value" = "before-backup"
test "$minio_value" = "before-backup"

printf 'Runtime dependency and backup/restore verification passed.\n'
