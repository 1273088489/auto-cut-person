#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
repo_dir=$(cd -- "$script_dir/.." && pwd)
artifact_dir=${RELEASE_GATE_ARTIFACT_DIR:-"${TMPDIR:-/tmp}/auto-cut-release-gate"}
mkdir -p "$artifact_dir"
compose_root=""
compose_env=""
compose_project=""
restart_broker_pid=""
playwright_image=${PLAYWRIGHT_IMAGE:-"mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48"}

stop_restart_broker() {
  if [[ -n "$restart_broker_pid" ]]; then
    kill "$restart_broker_pid" >/dev/null 2>&1 || true
    wait "$restart_broker_pid" >/dev/null 2>&1 || true
    restart_broker_pid=""
  fi
}

cleanup() {
  local exit_status=$?
  stop_restart_broker
  if [[ -n "$compose_env" && -f "$compose_env" ]]; then
    if [[ "$exit_status" -ne 0 && -n "$artifact_dir" ]]; then
      docker compose --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" \
        --profile application --profile gateway --profile synthetic ps > "$artifact_dir/compose-failure-health.log" 2>&1 || true
      docker compose --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" \
        --profile application --profile gateway --profile synthetic logs --no-color > "$artifact_dir/compose-failure.log" 2>&1 || true
    fi
    docker compose --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" \
      --profile application --profile gateway --profile synthetic down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  if [[ -n "$compose_root" ]]; then
    case "$compose_root" in
      "${TMPDIR:-/tmp}"/auto-cut-release-gate-*) rm -rf -- "$compose_root" ;;
    esac
  fi
}
trap cleanup EXIT HUP INT TERM

require() {
  command -v "$1" >/dev/null 2>&1 || { printf 'Required tool is missing: %s\n' "$1" >&2; exit 2; }
}

run_component() {
  local name=$1 directory=$2 command=$3
  (cd "$repo_dir/$directory" && bash -ec "$command") 2>&1 | tee "$artifact_dir/$name.log"
}

run_control_plane_integration() {
  docker run --rm --network "${compose_project}-app-internal" \
    -v "$repo_dir:/repo:ro" -w /repo/components/control-plane \
    -e TEST_DATABASE_URL="postgres://autocut:${postgres_password}@postgres:5432/autocut" \
    "${NODE_TEST_IMAGE:-node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0}" \
    node --test test/postgres.integration.test.js 2>&1 | tee "$artifact_dir/control-plane-integration.log"
}

run_media_worker_integration() {
  local restart_dir="$compose_root/restart-broker"
  mkdir -p "$restart_dir"
  (
    while true; do
      if [[ -s "$restart_dir/request" ]]; then
        local nonce
        nonce=$(<"$restart_dir/request")
        rm -f -- "$restart_dir/request" "$restart_dir/complete"
        if docker restart "$postgres_container" "$redis_container" >/dev/null; then
          printf '%s' "$nonce" > "$restart_dir/complete.tmp"
          mv -f -- "$restart_dir/complete.tmp" "$restart_dir/complete"
        else
          exit 1
        fi
      fi
      sleep 0.1
    done
  ) &
  restart_broker_pid=$!

  local status=0
  docker run --rm --network "${compose_project}-app-internal" \
    -v "$repo_dir:/repo:ro" -v "$restart_dir:/restart-broker" \
    -w /repo/components/media-worker \
    -e TEST_DATABASE_URL="postgres://autocut:${postgres_password}@postgres:5432/autocut" \
    -e TEST_REDIS_HOST=redis -e TEST_REDIS_PORT=6379 -e TEST_REDIS_PASSWORD="$redis_password" \
    -e TEST_POSTGRES_CONTAINER="$postgres_container" -e TEST_REDIS_CONTAINER="$redis_container" \
    -e TEST_DEPENDENCY_RESTART_REQUEST=/restart-broker/request \
    -e TEST_DEPENDENCY_RESTART_COMPLETE=/restart-broker/complete \
    "${NODE_TEST_IMAGE:-node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0}" \
    node --test test/durable.integration.test.js 2>&1 | tee "$artifact_dir/media-worker-integration.log" || status=${PIPESTATUS[0]}
  stop_restart_broker
  return "$status"
}

run_playwright() {
  local status=0
  docker run --rm --ipc=host --network "${compose_project}-app-internal" \
    -v "$repo_dir:/repo" -w /repo/components/e2e \
    --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 -e E2E_BASE_URL=http://web:4173 \
    "$playwright_image" npm run test:web 2>&1 | tee "$artifact_dir/playwright.log" || status=${PIPESTATUS[0]}
  if [[ -d "$repo_dir/components/e2e/test-results" ]]; then
    cp -a "$repo_dir/components/e2e/test-results" "$artifact_dir/playwright-test-results"
  fi
  return "$status"
}

for tool in node npm python3 docker git; do require "$tool"; done

# Bootstrap one unique dependency stack before black-box PostgreSQL/Redis tests.
compose_root=$(mktemp -d "${TMPDIR:-/tmp}/auto-cut-release-gate-XXXXXX")
compose_env="$compose_root/.env"
compose_project="autocut-gate-$$"
gate_port=$((20000 + ($$ % 10000)))
postgres_port=$((gate_port + 7))
redis_port=$((gate_port + 8))
synthetic_octet2=$((100 + (($$ / 250) % 100)))
synthetic_octet3=$((1 + ($$ % 250)))
synthetic_provider_ip="11.${synthetic_octet2}.${synthetic_octet3}.10"
synthetic_provider_subnet="11.${synthetic_octet2}.${synthetic_octet3}.0/24"
renderer_toolchain_dir=${RENDERER_TOOLCHAIN_DIR:-"$repo_dir/components/infra/.runtime/toolchains"}
if [[ ! -d "$renderer_toolchain_dir" ]]; then renderer_toolchain_dir="$compose_root/runtime/toolchains"; fi
COMPOSE_PROJECT_NAME="$compose_project" RUNTIME_DIR="$compose_root/runtime" ENV_FILE="$compose_env" \
  POSTGRES_PORT="$postgres_port" REDIS_PORT="$redis_port" \
  SYNTHETIC_PROVIDER_IP="$synthetic_provider_ip" SYNTHETIC_PROVIDER_SUBNET="$synthetic_provider_subnet" \
  RENDERER_TOOLCHAIN_DIR="$renderer_toolchain_dir" \
  CONTROL_PLANE_PORT=$((gate_port + 1)) MEDIA_WORKER_PORT=$((gate_port + 2)) \
  GATEWAY_ADAPTER_PORT=$((gate_port + 3)) MINIO_API_PORT=$((gate_port + 4)) \
  MINIO_CONSOLE_PORT=$((gate_port + 5)) OBJECT_GATEWAY_PORT=$((gate_port + 6)) WEB_PORT="$gate_port" \
  "$repo_dir/components/infra/scripts/bootstrap.sh" >/dev/null

compose=(docker compose --project-name "$compose_project" --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml")
"${compose[@]}" up -d --wait postgres redis 2>&1 | tee "$artifact_dir/dependencies-up.log"
postgres_container=$("${compose[@]}" ps -q postgres)
redis_container=$("${compose[@]}" ps -q redis)
postgres_password=$(<"$compose_root/runtime/secrets/postgres_password")
redis_password=$(<"$compose_root/runtime/secrets/redis_password")
export TEST_DATABASE_URL="postgres://autocut:${postgres_password}@127.0.0.1:${postgres_port}/autocut"
export TEST_REDIS_HOST=127.0.0.1
export TEST_REDIS_PORT="$redis_port"
export TEST_REDIS_PASSWORD="$redis_password"
export TEST_POSTGRES_CONTAINER="$postgres_container"
export TEST_REDIS_CONTAINER="$redis_container"

run_component control-plane components/control-plane 'npm run check && npm test'
run_control_plane_integration
run_component media-worker components/media-worker 'npm run check && npm test'
run_media_worker_integration
run_component renderer components/renderer 'node --check src/runtime.js && npm run verify:toolchain && npm run verify:supply-chain && npm run verify:fixtures && npm test'
run_component web components/web-app 'npm run lint && npm test && npm run build'
run_component contracts components/e2e 'npm run test:contracts'
run_component provider-replay components/e2e 'npm run test:worker'
run_component infra components/infra './scripts/verify.sh'
run_component e2e components/e2e 'npm test'

"${compose[@]}" --profile application --profile gateway --profile synthetic up --build -d --wait 2>&1 | tee "$artifact_dir/compose-up.log"
run_playwright
"${compose[@]}" ps --format json > "$artifact_dir/compose-health.json"
"${compose[@]}" logs --no-color > "$artifact_dir/compose.log"

git_diff_log="$artifact_dir/git-diff-check.log"
if git -C "$repo_dir" diff --check > "$git_diff_log" 2>&1; then
  if [[ ! -s "$git_diff_log" ]]; then printf 'git diff --check passed\n' > "$git_diff_log"; fi
else
  cat "$git_diff_log"
  exit 1
fi
cat "$git_diff_log"
node "$repo_dir/scripts/analyze-artifacts.mjs" "$artifact_dir"/*.log | tee "$artifact_dir/summary.json"
printf 'Release gate passed. Artifacts: %s\n' "$artifact_dir"
