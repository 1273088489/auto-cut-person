# Renderer

Owns deterministic FFmpeg composition from a versioned render manifest. It
produces platform export profiles, captions, audio mix, thumbnails, and media
metadata checks.

Primary owner: `video-streaming-engineer`.

## Contract

`schemas/v1/render-manifest.schema.json` documents manifest version `1.0`.
The manifest contains only internal `assetId` references; it never contains a
provider URL or provider credential. A separate asset catalog maps those IDs to
files below one controlled local root and marks every entry as persisted.

The v1 timeline uses integer milliseconds and half-open `[startMs, endMs)`
ranges. Scene positions are absolute, so a crossfade is represented by an
explicit overlap. Captions are one sorted, non-overlapping UTF-8 track. Export
profiles are deterministic H.264/yuv420p plus AAC/48 kHz/stereo at 30 fps.

Catalog MIME type, persistence marker, path containment, actual byte size,
streamed SHA-256, media streams, source duration, and every trim bound are
checked before rendering. Every unique source target stream is then fully
decoded with FFmpeg `-xerror`. Declared source metadata is treated as a receipt
hint; actual local bytes, full decode, and `ffprobe` results are authoritative.
Outputs are restricted to MP4.

`toolchain/linux-x64.json` pins one matching BtbN FFmpeg/ffprobe archive by
timestamped release URL, byte size, archive SHA-256, binary SHA-256 values, and
exact release token. `npm run toolchain:install` verifies those values before
atomically installing FFmpeg `n8.1.2-22-g94138f6973-20260717` below the ignored
`.tools/` directory and retains its GPL license file. The pinned default targets
glibc-based Linux x64, including Ubuntu under WSL2; other platforms must supply
an equivalently reviewed policy and build.

Online installation has a bounded, configurable 2 to 10 minute timeout via
`RENDERER_TOOLCHAIN_TIMEOUT_MS` (default 10 minutes). Offline image builds may
pass the reviewed archive directory as BuildKit context `renderer_toolchain_archive`; the
archive is not copied into the build context or final layers and still passes
the same size, archive hash, binary hash, release, capability, and license
checks.

Every fixture generation and render runs a capability preflight before reading
media. It requires a matching FFmpeg/ffprobe pair at version 8.1 or newer with
the same libavformat 62+ build, the GPL/libass/libx264 build flags, all pipeline
filters (including subtitles and xfade), and H.264/AAC encoders. Environment or
injected executable overrides must provide both absolute paths and pass the
same policy. Pinned binaries are re-hashed during every preflight, and spawned
media processes have bounded runtime and captured output. A job-wide
`AbortSignal` and deadline cover preflight, probe, source decode, hashing,
rendering, output decode, audio analysis, and publication preparation.
Cancellation sends `SIGTERM`, waits a bounded grace period, and then uses
`SIGKILL` if needed.

`RendererWorker` defaults to one active render and a 4 GiB aggregate temporary
disk quota. `RENDERER_MAX_CONCURRENCY`, `RENDERER_DISK_QUOTA_BYTES`, and
`RENDERER_JOB_TIMEOUT_MS` set process defaults. Each attempt reserves a
conservative amount before it starts, monitors actual staging bytes while
FFmpeg runs, and serializes attempts that target the same output path. Callers
may pass `signal`, `timeoutMs`, and `reservationBytes` without changing Render
Manifest v1.

Media, thumbnail, metadata, and the success receipt are built below an
attempt-unique `.renderer-work/` directory. Existing final files are backed up,
new artifacts are renamed on the same filesystem, and the `.receipt.json`
commit marker is published last. A failed or cancelled commit restores the old
files. Other failure, cancellation, timeout, and quota paths expose only a
component-local attempt receipt with stable code/stage and never publish a
success receipt or partial output. Temporary files are removed in all outcomes.

## Local fixture render

The fixtures are synthetic and generated locally. No provider call, API key, or
user media is used.

```bash
cd components/renderer
npm install
npm run toolchain:install
npm test
npm run verify:toolchain
npm run verify:supply-chain
npm run verify:fixtures
```

`verify:fixtures` creates synthetic image, video, voice, and music inputs under
`.tmp/`, renders 9:16, 1:1, and 16:9 outputs twice, writes thumbnails, metadata,
and receipts, checks every output with `ffprobe` and strict full decode, and
requires deterministic media/thumbnail hashes across repeated renders.

The resolver uses the installed pinned pair by default and never falls back to
`PATH`. An injected or `FFMPEG_PATH` / `FFPROBE_PATH` pair is accepted only with
an audited release token and both expected SHA-256 values (`FFMPEG_RELEASE`,
`FFMPEG_SHA256`, and `FFPROBE_SHA256`), then must pass the same preflight.

## CLI

```bash
node src/cli.js render \
  --manifest fixtures/v1/manifests/vertical.json \
  --assets .tmp/assets/catalog.json \
  --output .tmp/output/vertical.mp4
```

The output metadata JSON is written beside the media file with a
`.metadata.json` suffix. It records the manifest identity, SHA-256, byte size,
actual probe values, thumbnail metadata, source full-decode evidence, and
validation result. The `.receipt.json` sidecar is the publication commit marker
and records render/attempt outcome, timestamps, manifest hash, pinned toolchain,
source receipts, artifact hashes/sizes, and validation evidence without stderr
or absolute paths.

`RendererWorker.render` creates an attempt receipt once the supplied manifest
contains a usable `renderId` and `schemaVersion`; later manifest, output, asset,
media, resource, and publication failures carry a component-local failure
receipt. Invocation failures that occur before an attempt identity exists,
including unreadable/malformed manifest JSON or a manifest without identity in
`renderFromFiles`, are plain call errors and do not claim a job outcome receipt.
Once a readable manifest establishes that identity, manifest validation and
asset-catalog parsing/resolution failures carry the same failure receipt scope.

## Container and supply chain

`Dockerfile` builds the existing pinned FFmpeg release into a Node
`22.17.0-bookworm-slim` batch renderer image pinned to the reviewed
`sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0`
base digest. Runtime uses fixed UID/GID
`10001:10001`, an exec-form Node entrypoint for signal delivery, `/work` as the
only declared writable volume, and a bounded toolchain health check. It
is intended to run with a read-only root filesystem and a writable `/work`
mount, plus a writable `/tmp` tmpfs when the container runtime requires it.

The five-minute container health check is intentionally lightweight: it checks
both pinned executables and runs one bounded `ffmpeg -version` process. Full
binary hashing and capability provenance remain mandatory during image build,
explicit verification, and every render preflight.

`npm run supply-chain:generate` deterministically regenerates the Renderer
direct-material SBOM at `supply-chain/renderer.spdx.json` and
`THIRD_PARTY_NOTICES.md` from the lockfile and pinned toolchain policy. It is
not a complete inventory of Debian packages in the final image. `npm run
verify:supply-chain` compares the committed evidence byte-for-byte, validates
required SPDX fields/relationships/checksums, and verifies the installed GPL
license file's exact size and SHA-256. The image retains that license beside
FFmpeg/ffprobe; distribution still requires the release owner to satisfy GPL
source-offer and legal-review obligations.

NXT-012 integrates this image into the Compose build graph, revalidates the
pinned Linux x64 toolchain and base image, and generates a complete image and
OS-package SPDX document with the pinned networkless Syft evidence workflow.
Other target platforms still require their own digest and toolchain review.
