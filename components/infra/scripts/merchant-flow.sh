#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}

"$script_dir/bootstrap.sh" >/dev/null
if [ ! -f "$env_file" ]; then
  printf 'Missing %s.\n' "$env_file" >&2
  exit 1
fi
set -a
. "$env_file"
set +a

relay_token_file=${SECRETS_DIR:-"$component_dir/.runtime/secrets"}/new_api_gateway_token
if [ ! -s "$relay_token_file" ]; then
  printf 'A registered local New API relay token is required at %s.\n' "$relay_token_file" >&2
  exit 1
fi
if [ "$(stat -c %a "$relay_token_file")" != 600 ]; then
  printf 'The registered local New API relay token must have mode 0600.\n' >&2
  exit 1
fi

compose() {
  docker compose --env-file "$env_file" -f "$compose_file" \
    --profile gateway --profile application --profile synthetic "$@"
}

runtime_tmp=$(mktemp -d "${TMPDIR:-/tmp}/auto-cut-merchant-flow.XXXXXX")
cleanup() {
  rm -rf "$runtime_tmp"
}
trap cleanup EXIT HUP INT TERM
evidence_file="$runtime_tmp/flow.json"
receipt_file="$runtime_tmp/receipt.json"

compose up -d --wait --build

# This verifies token registration only against the local New API control path.
# The synthetic video flow below is routed to the isolated fixture Provider.
compose exec -T gateway-adapter python3 -c '
import json, os, urllib.request
token = open(os.environ["NEW_API_GATEWAY_TOKEN_FILE"], encoding="utf-8").read().strip()
request = urllib.request.Request("http://new-api:3000/v1/models", headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(request, timeout=5) as response:
    if response.status != 200:
        raise SystemExit("local New API token check failed")
    value = json.loads(response.read(1024 * 1024))
    if not isinstance(value, dict):
        raise SystemExit("local New API models response is invalid")
'

compose run --rm --no-deps --entrypoint node \
  --volume "$script_dir:/opt/nxt012:ro" \
  --volume "$runtime_tmp:/opt/nxt012-evidence" \
  web /opt/nxt012/merchant-flow.mjs \
  http://control-plane:3000 \
  /run/secrets/web_session_token \
  /opt/nxt012-evidence/flow.json

workspace_id=$(node -e 'const v=require(process.argv[1]);process.stdout.write(v.workspace_id)' "$evidence_file")
task_id=$(node -e 'const v=require(process.argv[1]);process.stdout.write(v.task_id)' "$evidence_file")

compose exec -T postgres psql \
  --username "$AUTOCUT_DB_USER" \
  --dbname "$AUTOCUT_DB_NAME" \
  --tuples-only --no-align \
  --set=workspace_id="$workspace_id" \
  --set=task_id="$task_id" > "$receipt_file" <<'SQL'
SELECT json_build_object(
  'asset_id', receipt.asset_id,
  'object_key', receipt.object_key,
  'sha256', receipt.sha256,
  'mime_type', receipt.mime_type,
  'byte_size', receipt.byte_size,
  'access', receipt.access,
  'verified', receipt.verified
) FROM worker_object_receipts receipt
JOIN worker_jobs job ON job.job_id = receipt.job_id
WHERE receipt.workspace_id = :'workspace_id' AND job.request_id = :'task_id';
SQL

node - "$evidence_file" "$receipt_file" <<'NODE'
const fs = require("node:fs");
const [flowPath, receiptPath] = process.argv.slice(2);
const flow = JSON.parse(fs.readFileSync(flowPath, "utf8"));
const raw = fs.readFileSync(receiptPath, "utf8").trim();
if (!raw) throw new Error("Worker receipt was not persisted");
const receipt = JSON.parse(raw);
if (receipt.asset_id !== flow.asset_id || receipt.mime_type !== flow.mime_type ||
    Number(receipt.byte_size) !== flow.byte_size || receipt.access !== "private" ||
    receipt.verified !== true || !/^workspaces\/[A-Za-z0-9_-]+\/provider-results\/[0-9a-f]{64}$/.test(receipt.object_key) ||
    !/^[0-9a-f]{64}$/.test(receipt.sha256)) {
  throw new Error("Worker receipt does not match the completed task");
}
NODE

object_key=$(node -e 'const v=require(process.argv[1]);process.stdout.write(v.object_key)' "$receipt_file")

VERIFY_OBJECT_KEY="$object_key" compose run --rm --no-deps \
  -e VERIFY_OBJECT_KEY --entrypoint /bin/sh minio-init -ec '
    case "$VERIFY_OBJECT_KEY" in workspaces/*/provider-results/*) ;; *) exit 2;; esac
    user=$(cat /run/secrets/minio_root_user)
    password=$(cat /run/secrets/minio_root_password)
    mc alias set local http://minio:9000 "$user" "$password" >/dev/null
    mc stat "local/${OBJECT_BUCKET:-autocut}/$VERIFY_OBJECT_KEY" >/dev/null
  '

gateway_identity=$(compose exec -T gateway-adapter awk '
  /^Uid:/ { uid=$2 }
  /^Gid:/ { gid=$2 }
  /^Groups:/ { groups=$2 }
  /^CapEff:/ { caps=$2 }
  END { print uid ":" gid ":" groups ":" caps }
' /proc/1/status)
if [ "$gateway_identity" != "65532:65532::0000000000000000" ]; then
  printf 'Gateway steady-state privilege contract failed.\n' >&2
  exit 1
fi

worker_status() {
  compose exec -T media-worker node -e \
    "fetch('http://127.0.0.1:3001/readyz').then(r=>process.stdout.write(String(r.status))).catch(()=>process.stdout.write('000'))"
}

wait_worker_status() {
  expected=$1
  deadline=$(( $(date +%s) + 30 ))
  while [ "$(worker_status)" != "$expected" ]; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      printf 'Worker readiness did not become %s.\n' "$expected" >&2
      exit 1
    fi
    sleep 1
  done
}

wait_worker_status 200
for dependency in gateway-adapter control-plane minio; do
  compose stop "$dependency" >/dev/null
  wait_worker_status 503
  if [ "$dependency" = minio ]; then
    compose up -d --wait minio minio-init >/dev/null
  else
    compose up -d --wait "$dependency" >/dev/null
  fi
  wait_worker_status 200
done

compose up -d --wait >/dev/null
printf 'Full synthetic merchant flow, receipt, object, and readiness recovery passed.\n'
