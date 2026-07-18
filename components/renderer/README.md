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
SHA-256, media streams, source duration, and every trim bound are checked before
rendering. Declared source metadata is treated as a receipt hint; actual local
bytes and `ffprobe` results are authoritative. Outputs are restricted to MP4.

`toolchain/linux-x64.json` pins one matching BtbN FFmpeg/ffprobe archive by
timestamped release URL, byte size, archive SHA-256, binary SHA-256 values, and
exact release token. `npm run toolchain:install` verifies those values before
atomically installing FFmpeg `n8.1.2-22-g94138f6973-20260717` below the ignored
`.tools/` directory and retains its GPL license file. The pinned default targets
glibc-based Linux x64, including Ubuntu under WSL2; other platforms must supply
an equivalently reviewed policy and build.

Every fixture generation and render runs a capability preflight before reading
media. It requires a matching FFmpeg/ffprobe pair at version 8.1 or newer with
the same libavformat 62+ build, the GPL/libass/libx264 build flags, all pipeline
filters (including subtitles and xfade), and H.264/AAC encoders. Environment or
injected executable overrides must provide both absolute paths and pass the
same policy. Pinned binaries are re-hashed during every preflight, and spawned
media processes have bounded runtime and captured output.

## Local fixture render

The fixtures are synthetic and generated locally. No provider call, API key, or
user media is used.

```bash
cd components/renderer
npm install
npm run toolchain:install
npm test
npm run verify:toolchain
npm run verify:fixtures
```

`verify:fixtures` creates synthetic image, video, voice, and music inputs under
`.tmp/`, renders 9:16, 1:1, and 16:9 outputs, writes thumbnails and metadata,
checks every output with `ffprobe`, and fully decodes each file with FFmpeg.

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
actual probe values, thumbnail metadata, and validation result.
