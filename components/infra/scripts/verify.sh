#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
repo_dir=$(CDPATH= cd -- "$component_dir/../.." && pwd)
compose_file="$component_dir/compose.yaml"
real_compose_file="$component_dir/compose.real-provider.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}
runtime=${1:-}

if [ "$runtime" != "" ] && [ "$runtime" != "--runtime" ] && [ "$runtime" != "--runtime-mock" ]; then
  printf 'usage: verify.sh [--runtime|--runtime-mock]\n' >&2
  exit 2
fi

for script in "$component_dir"/scripts/*.sh; do
  sh -n "$script"
done

PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover \
  -s "$component_dir/egress-proxy" -p 'test*.py' -v
for source in "$component_dir/egress-proxy/proxy.py" "$component_dir/egress-proxy/runtime_smoke.py"; do
  python3 -c 'from pathlib import Path; compile(Path(__import__("sys").argv[1]).read_text(), __import__("sys").argv[1], "exec")' \
    "$source"
done
node --check "$component_dir/../renderer/src/runtime.js"
node --check "$component_dir/object-gateway/server.mjs"
node --test "$component_dir/object-gateway/cors.test.mjs"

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
docker compose --env-file "$env_file" -f "$compose_file" \
  --profile gateway --profile application --profile synthetic config --quiet

real_verify_root=$(mktemp -d "${TMPDIR:-/tmp}/auto-cut-real-provider-config.XXXXXX")
real_secrets="$real_verify_root/secrets"
mkdir -m 700 "$real_secrets"
printf '%s\n' 'NXT020_REAL_SECRET_CANARY_DO_NOT_LOG' > "$real_secrets/deepseek_api_key"
printf '%s\n' 'NXT020_REAL_SECRET_CANARY_DO_NOT_LOG' > "$real_secrets/agnes_video_api_key"
chmod 600 "$real_secrets/deepseek_api_key" "$real_secrets/agnes_video_api_key"
REAL_PROVIDER_SECRETS_DIR="$real_secrets" \
AGNES_RESULT_ALLOWED_HOSTS=media.agnes-ai.com \
  docker compose --env-file "$env_file" -f "$compose_file" -f "$real_compose_file" \
    --profile gateway --profile application --profile real-provider config --quiet

rendered_compose=$(mktemp "${TMPDIR:-/tmp}/auto-cut-compose-policy.XXXXXX")
cleanup_static() {
  rm -f "$rendered_compose"
  rm -rf "$real_verify_root"
}
trap cleanup_static EXIT HUP INT TERM
docker compose --env-file "$env_file" -f "$compose_file" \
  --profile gateway --profile application --profile synthetic config --format json > "$rendered_compose"
python3 "$component_dir/scripts/check-compose.py" < "$rendered_compose"
docker compose --env-file "$env_file" -f "$compose_file" -f "$component_dir/compose.manual.yaml" \
  --profile gateway --profile application --profile synthetic config --format json > "$rendered_compose"
python3 "$component_dir/scripts/check-compose.py" --manual < "$rendered_compose"
REAL_PROVIDER_SECRETS_DIR="$real_secrets" \
AGNES_RESULT_ALLOWED_HOSTS=media.agnes-ai.com \
  docker compose --env-file "$env_file" -f "$compose_file" -f "$real_compose_file" \
    --profile gateway --profile application --profile real-provider config --format json > "$rendered_compose"
python3 "$component_dir/scripts/check-compose.py" --real-provider < "$rendered_compose"
if grep -q 'NXT020_REAL_SECRET_CANARY_DO_NOT_LOG' "$rendered_compose"; then
  printf 'Real Provider secret canary appeared in rendered Compose output.\n' >&2
  exit 1
fi
rm -f "$rendered_compose"
rm -rf "$real_verify_root"
trap - EXIT HUP INT TERM

printf 'Static infrastructure verification passed.\n'

if [ "$runtime" != "--runtime" ] && [ "$runtime" != "--runtime-mock" ]; then
  exit 0
fi

PYTHONDONTWRITEBYTECODE=1 python3 "$component_dir/egress-proxy/runtime_smoke.py"

verification_id="auto-cut-infra-verify-$$"
verification_root=${TMPDIR:-/tmp}/$verification_id
verification_env="$verification_root/.env"
subnet_b=$((100 + (($$ / 250) % 100)))
subnet_c=$((1 + ($$ % 250)))
synthetic_subnet="11.${subnet_b}.${subnet_c}.0/24"
synthetic_ip="11.${subnet_b}.${subnet_c}.10"

cleanup() {
  if [ -f "$verification_env" ]; then
    docker compose --env-file "$verification_env" -f "$compose_file" \
      --profile application --profile gateway --profile synthetic down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  case $verification_root in
    "${TMPDIR:-/tmp}"/auto-cut-infra-verify-*) rm -rf "$verification_root" ;;
  esac
}
trap cleanup EXIT HUP INT TERM

COMPOSE_PROJECT_NAME="$verification_id" \
MINIO_API_PORT=0 \
MINIO_CONSOLE_PORT=0 \
SYNTHETIC_PROVIDER_SUBNET="$synthetic_subnet" \
SYNTHETIC_PROVIDER_IP="$synthetic_ip" \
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

verify_synthetic_full_stack() {
  startup_log="$verification_root/compose-startup.log"
  if ! compose --profile gateway --profile application --profile synthetic up -d --wait --build >"$startup_log" 2>&1; then
    cat "$startup_log" >&2
    exit 1
  fi
  rm -f "$startup_log"
  for service in egress-proxy new-api gateway-adapter media-worker renderer synthetic-provider; do
    compose ps --format json "$service" | node -e '
      let input=""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => {
        const parsed = JSON.parse(input); const value = Array.isArray(parsed) ? parsed[0] : parsed;
        process.exit(value?.State === "running" && value?.Health === "healthy" ? 0 : 1);
      });
    '
  done
  synthetic_mounts=$(compose --profile synthetic exec -T synthetic-provider sh -ec 'find /run/secrets -maxdepth 1 -type f -printf "%f\n" | sort')
  case "$synthetic_mounts" in
    *agnes_video_api_key*|*deepseek_api_key*)
      printf 'Synthetic Provider received a real Provider secret mount.\n' >&2
      exit 1
      ;;
  esac
  gateway_uid=$(compose --profile gateway exec -T gateway-adapter awk '/^Uid:/{print $2}' /proc/1/status)
  if [ "$gateway_uid" != 65532 ]; then
    printf 'Gateway adapter did not drop privileges after secret preparation.\n' >&2
    exit 1
  fi
}

env_file="$verification_env"
if [ "$runtime" = "--runtime-mock" ]; then
  verify_synthetic_full_stack
  printf 'Synthetic full-stack and secret-boundary verification passed.\n'
  exit 0
fi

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
  --command "UPDATE infra_restore_probe SET value = 'after-backup';" \
  --command 'CREATE TABLE infra_restore_mutation_only(value text);' >/dev/null
compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli SET infra-restore-probe after-backup >/dev/null; redis-cli SET infra-restore-mutation-only present >/dev/null'
compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  printf after-backup | mc pipe "local/${OBJECT_BUCKET:-autocut}/infra-restore-probe.txt" >/dev/null
  printf mutation-only | mc pipe "local/${OBJECT_BUCKET:-autocut}/infra-restore-mutation-only.txt" >/dev/null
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
postgres_mutation=$(compose exec -T postgres psql \
  --username "$AUTOCUT_DB_USER" \
  --dbname "$AUTOCUT_DB_NAME" \
  --tuples-only --no-align \
  --command "SELECT to_regclass('public.infra_restore_mutation_only') IS NULL;")
redis_mutation=$(compose exec -T redis sh -ec \
  'REDISCLI_AUTH=$(cat /run/secrets/redis_password); export REDISCLI_AUTH; redis-cli --raw EXISTS infra-restore-mutation-only')
if compose run --rm --no-deps --entrypoint /bin/sh minio-init -ec '
  user=$(cat /run/secrets/minio_root_user)
  password=$(cat /run/secrets/minio_root_password)
  mc alias set local http://minio:9000 "$user" "$password" >/dev/null
  mc stat "local/${OBJECT_BUCKET:-autocut}/infra-restore-mutation-only.txt" >/dev/null 2>&1
'; then
  printf 'Restore retained a mutation-only MinIO object.\n' >&2
  exit 1
fi

assert_equal() {
  name=$1
  expected=$2
  actual=$3
  if [ "$actual" != "$expected" ]; then
    printf 'Post-restore check failed: %s.\n' "$name" >&2
    exit 1
  fi
}

assert_equal postgres_probe before-backup "$postgres_value"
assert_equal redis_probe before-backup "$redis_value"
assert_equal minio_probe before-backup "$minio_value"
assert_equal postgres_clean_target t "$postgres_mutation"
assert_equal redis_clean_target 0 "$redis_mutation"

compose --profile application up -d --wait control-plane
compose --profile application up -d --no-deps web
application_deadline=$(( $(date +%s) + 30 ))
until compose --profile application exec -T web node -e \
  "fetch('http://127.0.0.1:4173/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; do
  if [ "$(date +%s)" -ge "$application_deadline" ]; then
    printf 'Disposable Control Plane/Web readiness timed out.\n' >&2
    exit 1
  fi
  sleep 1
done
control_uid=$(compose --profile application exec -T control-plane id -u)
web_uid=$(compose --profile application exec -T web id -u)
if [ "$control_uid" = 0 ] || [ "$web_uid" = 0 ]; then
  printf 'Disposable application container ran as root.\n' >&2
  exit 1
fi
compose --profile application exec -T web node -e \
  "Promise.all([fetch('http://127.0.0.1:4173/'),fetch('http://127.0.0.1:4173/runtime-config.js')]).then(async rs=>{const b=await Promise.all(rs.map(r=>r.text()));if(rs.some(r=>!r.ok)||!b[0].includes('/runtime-config.js')||!b[1].includes('__AUTO_CUT_CONFIG__'))process.exit(1)}).catch(()=>process.exit(1))"

verify_synthetic_full_stack

printf 'Runtime dependency, recovery, synthetic full-stack, and secret-boundary verification passed.\n'
