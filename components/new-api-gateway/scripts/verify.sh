#!/bin/sh
set -eu

component_dir="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
repo_root="$(CDPATH='' cd -- "$component_dir/../.." && pwd)"

cd "$repo_root"
python3 -m unittest discover -s components/new-api-gateway/tests -p 'test*.py' -v
python3 -m compileall -q components/new-api-gateway/src components/new-api-gateway/tests
AGNES_LLM_IMAGE_BASE_URL=https://provider.invalid \
  python3 components/new-api-gateway/src/bootstrap_channels.py check >/dev/null
if grep -Ev '^[[:space:]]*(#.*|$|[A-Za-z_][A-Za-z0-9_]*=)$' \
  components/new-api-gateway/.env.example | grep -q .; then
  echo ".env.example must contain only empty assignments and comments" >&2
  exit 1
fi
docker compose --env-file components/new-api-gateway/.env.example \
  -f components/new-api-gateway/docker-compose.yml config --quiet
external_secrets_dir="${TMPDIR:-/tmp}/auto-cut-nxt007-secrets-$$"
staged_runtime_dir="${TMPDIR:-/tmp}/auto-cut-nxt007-runtime-$$"
trap 'rm -rf "$external_secrets_dir" "$staged_runtime_dir"' EXIT HUP INT TERM
SECRETS_DIR="$external_secrets_dir" components/new-api-gateway/scripts/bootstrap-local.sh >/dev/null
SECRETS_DIR="$external_secrets_dir" components/new-api-gateway/scripts/bootstrap-mock.sh >/dev/null
test "$(stat -c '%a' "$external_secrets_dir")" = "700"
test "$(stat -c '%a' "$external_secrets_dir/worker_gateway_token")" = "600"
cmp components/contracts/security/v1/sanitizer-policy.json \
  components/new-api-gateway/config/sanitizer-policy.json
mkdir -p "$staged_runtime_dir"
cp -R components/new-api-gateway/src components/new-api-gateway/config "$staged_runtime_dir/"
PYTHONPATH="$staged_runtime_dir/src" python3 -c 'import sanitizer; assert sanitizer.POLICY_PATH.parent.name == "config"'
test "$(git check-ignore -v components/new-api-gateway/.runtime/secrets/probe 2>/dev/null | wc -l)" -ge 1
test "$(git check-ignore -v components/new-api-gateway/.runtime/secrets/deepseek_api_key 2>/dev/null | wc -l)" -ge 1
grep -q '^\.runtime/' components/new-api-gateway/.dockerignore
grep -q '^\.env\.\*' components/new-api-gateway/.dockerignore
grep -q 'deepseek_api_key:' components/new-api-gateway/docker-compose.yml
grep -q 'DEEPSEEK_API_KEY_FILE: /run/secrets/deepseek_api_key' components/new-api-gateway/docker-compose.yml
! grep -q 'DEEPSEEK_API_KEY=' components/new-api-gateway/.env.example components/new-api-gateway/.env.mock.example
! sed -n '/mock-provider:/,/^  [a-z].*:/p' components/new-api-gateway/docker-compose.yml | grep -q 'deepseek_api_key'
git diff --check
