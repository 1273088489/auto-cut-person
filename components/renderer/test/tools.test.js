import assert from "node:assert/strict";
import test from "node:test";
import { preflightTools, resolveTools, run, validateToolchainCapabilities } from "../src/tools.js";

const filters = [
  "adelay", "aformat", "alimiter", "amerge", "anull", "anullsrc", "apad", "aresample",
  "asetpts", "atrim", "color", "crop", "ebur128", "fade", "format", "fps",
  "loudnorm", "overlay", "pad", "pan", "scale", "setsar", "settb", "setpts",
  "subtitles", "trim", "volume", "xfade"
].map((name) => ` ... ${name} input`).join("\n");

const valid = {
  ffmpegVersion: "ffmpeg version n8.1.2-22-g94138f6973-20260717 build\nlibavformat    62.  3.100 / 62.  3.100\n",
  ffprobeVersion: "ffprobe version n8.1.2-22-g94138f6973-20260717 build\nlibavformat    62.  3.100 / 62.  3.100\n",
  buildConfiguration: "configuration: --enable-gpl --enable-libass --enable-libx264\n",
  filters,
  encoders: " V....D libx264 encoder\n A....D aac encoder\n",
  expectedRelease: "n8.1.2-22-g94138f6973-20260717"
};

test("toolchain capability policy accepts the pinned modern feature set", () => {
  const report = validateToolchainCapabilities(valid);
  assert.equal(report.release, "n8.1.2-22-g94138f6973-20260717");
  assert.equal(report.ffmpegVersion, "8.1.2");
  assert.equal(report.libavformatVersion, "62.3.100");
});

test("toolchain capability policy rejects old or incomplete FFmpeg builds", () => {
  assert.throws(
    () => validateToolchainCapabilities({
      ...valid,
      ffmpegVersion: "ffmpeg version 4.1.0-static\nlibavformat    58.  1.100 / 58.  1.100\n",
      ffprobeVersion: "ffprobe version 4.1.0-static\nlibavformat    58.  1.100 / 58.  1.100\n",
      expectedRelease: undefined
    }),
    /FFmpeg 4.1.0 is below required 8.1/
  );
  assert.throws(
    () => validateToolchainCapabilities({ ...valid, filters: filters.replace(" ... xfade input", "") }),
    /missing filters: xfade/
  );
  assert.throws(
    () => validateToolchainCapabilities({ ...valid, encoders: " A....D aac encoder\n" }),
    /missing encoders: libx264/
  );
  assert.throws(
    () => validateToolchainCapabilities({ ...valid, buildConfiguration: valid.buildConfiguration.replace(" --enable-libass", "") }),
    /missing build flags: --enable-libass/
  );
  assert.throws(
    () => validateToolchainCapabilities({ ...valid, ffprobeVersion: valid.ffprobeVersion.replace("62.  3.100", "62.  4.100") }),
    /libavformat versions do not match/
  );
  assert.throws(
    () => validateToolchainCapabilities({ ...valid, ffprobeVersion: valid.ffprobeVersion.replace("n8.1.2-22", "n8.1.2-23") }),
    /ffmpeg .* and ffprobe .* do not match/
  );
});

test("tool resolution rejects a partial executable override", async () => {
  await assert.rejects(resolveTools({ ffmpeg: "/tmp/ffmpeg" }), /must be provided together/);
  await assert.rejects(
    resolveTools({ ffmpeg: "/tmp/ffmpeg", ffprobe: "/tmp/ffprobe" }),
    /require FFMPEG_RELEASE, FFMPEG_SHA256, and FFPROBE_SHA256/
  );
  await assert.rejects(
    resolveTools({
      ffmpeg: "relative/ffmpeg",
      ffprobe: "relative/ffprobe",
      expectedRelease: valid.expectedRelease,
      expectedSha256: { ffmpeg: "a", ffprobe: "b" }
    }),
    /must be absolute paths/
  );
  const pinned = await resolveTools();
  await assert.rejects(
    resolveTools({ ...pinned, policyId: "forged-policy" }),
    /does not match the committed policy/
  );
});

test("toolchain preflight rejects an installed binary hash mismatch", async () => {
  const tools = await resolveTools();
  await assert.rejects(
    preflightTools({ ffmpeg: tools.ffmpeg, ffprobe: tools.ffprobe }),
    /requires an expected release and two 64-hex SHA-256 values/
  );
  await assert.rejects(
    preflightTools({
      ...tools,
      expectedSha256: { ffmpeg: tools.expectedSha256.ffmpeg }
    }),
    /requires an expected release and two 64-hex SHA-256 values/
  );
  await assert.rejects(
    preflightTools({
      ...tools,
      expectedSha256: { ...tools.expectedSha256, ffmpeg: "0".repeat(64) }
    }),
    /ffmpeg is not an executable file .* SHA-256 mismatch/
  );
});

test("run terminates an active child on AbortSignal without waiting for a sleep", async () => {
  const controller = new AbortController();
  let ready = false;
  const promise = run("/bin/sh", ["-c", "echo READY; trap 'exit 0' TERM; while :; do :; done"], {
    signal: controller.signal,
    killGraceMs: 50,
    onStdout(chunk) {
      if (!ready && chunk.toString().includes("READY")) {
        ready = true;
        controller.abort();
      }
    }
  });
  await assert.rejects(promise, { name: "AbortError" });
  assert.equal(ready, true);
});

test("run reports timeout after terminating a child", async () => {
  await assert.rejects(
    run("/bin/sh", ["-c", "trap 'exit 0' TERM; while :; do :; done"], { timeoutMs: 10, killGraceMs: 10 }),
    { name: "TimeoutError", code: "RENDER_TIMEOUT" }
  );
});
