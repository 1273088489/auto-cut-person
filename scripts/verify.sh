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
reserved_networks=()
compose_manual="$repo_dir/components/infra/compose.manual.yaml"
compose_gate="$repo_dir/components/infra/compose.gate.yaml"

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
      docker compose --project-name "$compose_project" --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" -f "$compose_manual" -f "$compose_gate" \
        --profile application --profile gateway --profile synthetic ps > "$artifact_dir/compose-failure-health.log" 2>&1 || true
      docker compose --project-name "$compose_project" --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" -f "$compose_manual" -f "$compose_gate" \
        --profile application --profile gateway --profile synthetic logs --no-color > "$artifact_dir/compose-failure.log" 2>&1 || true
    fi
    docker compose --project-name "$compose_project" --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" -f "$compose_manual" -f "$compose_gate" \
      --profile application --profile gateway --profile synthetic down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  if ((${#reserved_networks[@]} > 0)); then
    docker network rm "${reserved_networks[@]}" >/dev/null 2>&1 || true
    reserved_networks=()
  fi
  if [[ -n "$compose_root" ]]; then
    case "$compose_root" in
      "${TMPDIR:-/tmp}"/auto-cut-release-gate-*) rm -rf -- "$compose_root" ;;
    esac
  fi
}
trap cleanup EXIT HUP INT TERM

reserve_gate_networks() {
  local seed=$1 offset index octet2 octet3 subnet name compose_version failed internal
  local keys=(app-internal gateway-internal gateway-upstream gateway-access egress-control egress-uplink manual-host-access synthetic-provider-net)
  local suffixes=(app-internal gateway-internal gateway-upstream gateway-access egress-control egress-uplink manual-host-access synthetic-provider)
  local variables=(GATE_APP_INTERNAL_SUBNET GATE_GATEWAY_INTERNAL_SUBNET GATE_GATEWAY_UPSTREAM_SUBNET GATE_GATEWAY_ACCESS_SUBNET GATE_EGRESS_CONTROL_SUBNET GATE_EGRESS_UPLINK_SUBNET GATE_MANUAL_HOST_ACCESS_SUBNET SYNTHETIC_PROVIDER_SUBNET)
  compose_version=$(docker compose version --short)
  for offset in {0..99}; do
    octet2=$((100 + ((seed / 250 + offset) % 100)))
    octet3=$(((seed + offset * 8) % 240))
    failed=false
    reserved_networks=()
    for index in "${!keys[@]}"; do
      subnet="11.${octet2}.$((octet3 + index)).0/24"
      name="${compose_project}-${suffixes[$index]}"
      internal=()
      if [[ "${keys[$index]}" != "egress-uplink" && "${keys[$index]}" != "manual-host-access" ]]; then internal=(--internal); fi
      if docker network create --driver bridge "${internal[@]}" --subnet "$subnet" \
        --label "com.docker.compose.project=${compose_project}" \
        --label "com.docker.compose.network=${keys[$index]}" \
        --label "com.docker.compose.version=${compose_version}" \
        "$name" >/dev/null 2>&1; then
        reserved_networks+=("$name")
        printf -v "${variables[$index]}" '%s' "$subnet"
      else
        failed=true
        break
      fi
    done
    if [[ "$failed" == false ]]; then
      synthetic_provider_subnet=$SYNTHETIC_PROVIDER_SUBNET
      synthetic_provider_ip="${SYNTHETIC_PROVIDER_SUBNET%0/24}10"
      export GATE_APP_INTERNAL_SUBNET GATE_GATEWAY_INTERNAL_SUBNET GATE_GATEWAY_UPSTREAM_SUBNET
      export GATE_GATEWAY_ACCESS_SUBNET GATE_EGRESS_CONTROL_SUBNET GATE_EGRESS_UPLINK_SUBNET
      export GATE_MANUAL_HOST_ACCESS_SUBNET
      return 0
    fi
    if ((${#reserved_networks[@]} > 0)); then docker network rm "${reserved_networks[@]}" >/dev/null 2>&1 || true; fi
  done
  reserved_networks=()
  printf 'Unable to reserve isolated release-gate networks.\n' >&2
  return 1
}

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
  (
    cd "$repo_dir/components/e2e"
    CI=1 E2E_BASE_URL="http://127.0.0.1:${gate_port}" npm run test:web
  ) 2>&1 | tee "$artifact_dir/playwright.log" || status=${PIPESTATUS[0]}
  if [[ -d "$repo_dir/components/e2e/test-results" ]]; then
    cp -a "$repo_dir/components/e2e/test-results" "$artifact_dir/playwright-test-results"
  fi
  return "$status"
}

for tool in node npm python3 docker git; do require "$tool"; done

# The gate always allocates a paired synthetic IP/subnet. Do not let an
# inherited one-sided override leak into component-level Compose checks.
unset SYNTHETIC_PROVIDER_IP SYNTHETIC_PROVIDER_SUBNET

# Bootstrap one unique dependency stack before black-box PostgreSQL/Redis tests.
compose_root=$(mktemp -d "${TMPDIR:-/tmp}/auto-cut-release-gate-XXXXXX")
compose_env="$compose_root/.env"
compose_project="autocut-gate-$$"
gate_port=$((20000 + ($$ % 10000)))
postgres_port=$((gate_port + 7))
redis_port=$((gate_port + 8))
reserve_gate_networks "$$"
renderer_toolchain_dir=${RENDERER_TOOLCHAIN_DIR:-"$repo_dir/components/infra/.runtime/toolchains"}
if [[ ! -d "$renderer_toolchain_dir" ]]; then renderer_toolchain_dir="$compose_root/runtime/toolchains"; fi
# Compose gives the invoking shell precedence over --env-file. Export every
# gate-owned value so an inherited manual-stack environment cannot redirect
# ports, runtime paths, or explicitly named networks away from this project.
export COMPOSE_PROJECT_NAME="$compose_project"
export RUNTIME_DIR="$compose_root/runtime" ENV_FILE="$compose_env"
export POSTGRES_PORT="$postgres_port" REDIS_PORT="$redis_port"
export CONTROL_PLANE_PORT=$((gate_port + 1)) MEDIA_WORKER_PORT=$((gate_port + 2))
export GATEWAY_ADAPTER_PORT=$((gate_port + 3)) MINIO_API_PORT=$((gate_port + 4))
export MINIO_CONSOLE_PORT=$((gate_port + 5)) OBJECT_GATEWAY_PORT=$((gate_port + 6)) WEB_PORT="$gate_port"
export SYNTHETIC_PROVIDER_IP="$synthetic_provider_ip" SYNTHETIC_PROVIDER_SUBNET="$synthetic_provider_subnet"
export RENDERER_TOOLCHAIN_DIR="$renderer_toolchain_dir"
"$repo_dir/components/infra/scripts/bootstrap.sh" >/dev/null

compose=(docker compose --project-name "$compose_project" --env-file "$compose_env" -f "$repo_dir/components/infra/compose.yaml" -f "$compose_manual" -f "$compose_gate")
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
