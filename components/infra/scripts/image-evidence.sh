#!/bin/sh
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
component_dir=$(CDPATH='' cd -- "$script_dir/.." && pwd)
compose_file="$component_dir/compose.yaml"
env_file=${ENV_FILE:-"$component_dir/.env"}
destination=${1:-"$component_dir/.runtime/evidence/images"}
syft_image='anchore/syft@sha256:d755e38b255045ebec12acacdb0f50b8b8781979116bbf2b9fa3bd5fb4a355af'
sbom_timeout_seconds=${SBOM_TIMEOUT_SECONDS:-180}

case $sbom_timeout_seconds in
  ''|*[!0-9]*) printf 'SBOM_TIMEOUT_SECONDS must be an integer.\n' >&2; exit 1 ;;
esac
if [ "$sbom_timeout_seconds" -lt 30 ] || [ "$sbom_timeout_seconds" -gt 600 ]; then
  printf 'SBOM_TIMEOUT_SECONDS must be between 30 and 600.\n' >&2
  exit 1
fi

if [ ! -f "$env_file" ]; then
  printf 'Missing %s; run scripts/bootstrap.sh first.\n' "$env_file" >&2
  exit 1
fi
if ! docker image inspect "$syft_image" >/dev/null 2>&1; then
  printf 'The pinned Syft image %s is required for image evidence.\n' "$syft_image" >&2
  exit 1
fi

umask 077
destination_parent=$(dirname -- "$destination")
destination_name=$(basename -- "$destination")
mkdir -p "$destination_parent"
destination_parent=$(CDPATH='' cd -- "$destination_parent" && pwd)
destination="$destination_parent/$destination_name"

destination_existed=false
if [ -e "$destination" ] || [ -L "$destination" ]; then
  if [ ! -d "$destination" ] || [ -L "$destination" ]; then
    printf 'Evidence destination must be a directory: %s\n' "$destination" >&2
    exit 1
  fi
  if [ -n "$(find "$destination" -mindepth 1 -print -quit)" ]; then
    printf 'Refusing to overwrite non-empty evidence directory: %s\n' "$destination" >&2
    exit 1
  fi
  destination_existed=true
fi

work_dir=$(mktemp -d "$destination_parent/.${destination_name}.tmp.XXXXXX")
evidence_dir="$work_dir/evidence"
archive_dir="$work_dir/archives"
mkdir -p "$evidence_dir" "$archive_dir"

cleanup() {
  if [ -n "${work_dir:-}" ] && [ -d "$work_dir" ]; then
    rm -rf -- "$work_dir"
  fi
}
stop() {
  trap - EXIT HUP INT TERM
  cleanup
  exit 1
}
trap cleanup EXIT
trap stop HUP INT TERM

syft_uid=$(id -u)
syft_gid=$(id -g)
write_sbom() {
  archive_path=$1
  timeout "$sbom_timeout_seconds" docker run --rm \
    --network none \
    --read-only \
    --cap-drop ALL \
    --security-opt no-new-privileges=true \
    --user "$syft_uid:$syft_gid" \
    --env SYFT_CHECK_FOR_APP_UPDATE=false \
    --env SYFT_CACHE_DIR=/tmp/syft-cache \
    --env XDG_CACHE_HOME=/tmp/cache \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=4g,mode=1777 \
    --mount "type=bind,source=$archive_path,target=/input/image.tar,readonly" \
    "$syft_image" docker-archive:/input/image.tar -o spdx-json
}

timeout "$sbom_timeout_seconds" docker run --rm \
  --network none \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges=true \
  --user "$syft_uid:$syft_gid" \
  --env SYFT_CHECK_FOR_APP_UPDATE=false \
  --env SYFT_CACHE_DIR=/tmp/syft-cache \
  --env XDG_CACHE_HOME=/tmp/cache \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=4g,mode=1777 \
  "$syft_image" version --output json > "$evidence_dir/sbom-tool.json"
printf '%s\n' syft-container > "$evidence_dir/sbom-tool.name"
printf '%s\n' "$syft_image" > "$evidence_dir/sbom-tool.ref"

images=$(docker compose --env-file "$env_file" -f "$compose_file" \
  --profile gateway --profile application --profile synthetic config --images | LC_ALL=C sort -u)
if [ -z "$images" ]; then
  printf 'Compose did not resolve any images for evidence.\n' >&2
  exit 1
fi
image_count=$(printf '%s\n' "$images" | awk 'NF { count += 1 } END { print count + 0 }')
sbom_parallelism=${SBOM_PARALLELISM:-3}
case $sbom_parallelism in
  1|2|3|4) ;;
  *) printf 'SBOM_PARALLELISM must be between 1 and 4.\n' >&2; exit 1 ;;
esac

scan_archive() {
  archive_path=$1
  sbom_path=$2
  image_ref=$3
  if ! write_sbom "$archive_path" > "$sbom_path"; then
    printf 'Syft scan failed for image: %s\n' "$image_ref" >&2
    return 1
  fi
  if [ ! -s "$sbom_path" ]; then
    printf 'Syft produced an empty SPDX document for image: %s\n' "$image_ref" >&2
    return 1
  fi
  python3 - "$sbom_path" "$image_ref" <<'PY'
import json
import sys

path, image = sys.argv[1:]
try:
    with open(path, encoding="utf-8") as stream:
        document = json.load(stream)
except (OSError, json.JSONDecodeError) as error:
    raise SystemExit(f"Invalid SPDX JSON for {image}: {error}")
if document.get("spdxVersion") != "SPDX-2.3" or document.get("SPDXID") != "SPDXRef-DOCUMENT":
    raise SystemExit(f"Invalid SPDX document metadata for {image}")
PY
  rm -f -- "$archive_path"
}

pids=''
running=0
wait_batch() {
  failed=false
  for pid in $pids; do
    if ! wait "$pid"; then failed=true; fi
  done
  pids=''
  running=0
  if [ "$failed" = true ]; then
    printf 'One or more image SBOM scans failed.\n' >&2
    exit 1
  fi
}

index=0
old_ifs=$IFS
IFS='
'
for image in $images; do
  index=$((index + 1))
  archive="$archive_dir/image-$index.tar"
  sbom="$evidence_dir/image-$index.spdx.json"
  printf 'Scanning image %s/%s: %s\n' "$index" "$image_count" "$image"

  printf '%s\n' "$image" > "$evidence_dir/image-$index.ref"
  docker image inspect "$image" > "$evidence_dir/image-$index.inspect.json"
  docker image inspect --format '{{.Id}}' "$image" > "$evidence_dir/image-$index.digest"
  docker image save --output "$archive" "$image"
  if [ ! -s "$archive" ]; then
    printf 'Docker produced an empty archive for image: %s\n' "$image" >&2
    exit 1
  fi

  (scan_archive "$archive" "$sbom" "$image") &
  pids="${pids}${pids:+
}$!"
  running=$((running + 1))
  if [ "$running" -ge "$sbom_parallelism" ]; then wait_batch; fi
done
if [ "$running" -gt 0 ]; then wait_batch; fi
IFS=$old_ifs

checksums="$work_dir/SHA256SUMS"
(
  cd "$evidence_dir"
  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > "$checksums"
)
test -s "$checksums"
mv -- "$checksums" "$evidence_dir/SHA256SUMS"
(cd "$evidence_dir" && sha256sum --check --strict --status SHA256SUMS)

if [ "$destination_existed" = true ]; then
  rmdir -- "$destination"
fi
mv -- "$evidence_dir" "$destination"
work_dir_to_remove=$work_dir
work_dir=''
rm -rf -- "$work_dir_to_remove"
trap - EXIT HUP INT TERM
printf 'Image digest and SBOM evidence completed: %s\n' "$destination"
