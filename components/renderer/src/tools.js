import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile } from "./hash.js";

const COMPONENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POLICY_FILE = path.join(COMPONENT_ROOT, "toolchain", "linux-x64.json");
const MIN_FFMPEG_VERSION = [8, 1];
const MIN_LIBAVFORMAT_MAJOR = 62;
const REQUIRED_FILTERS = [
  "adelay", "aformat", "alimiter", "amerge", "anull", "anullsrc", "apad", "aresample",
  "asetpts", "atrim", "color", "crop", "ebur128", "fade", "format", "fps",
  "loudnorm", "overlay", "pad", "pan", "scale", "setsar", "settb", "setpts",
  "subtitles", "trim", "volume", "xfade"
];
const REQUIRED_ENCODERS = ["aac", "libx264"];
const REQUIRED_BUILD_FLAGS = ["--enable-gpl", "--enable-libass", "--enable-libx264"];

export async function resolveTools(overrides = {}) {
  const overrideFfmpeg = overrides.ffmpeg ?? process.env.FFMPEG_PATH;
  const overrideFfprobe = overrides.ffprobe ?? process.env.FFPROBE_PATH;
  if (Boolean(overrideFfmpeg) !== Boolean(overrideFfprobe)) {
    throw new TypeError("FFMPEG_PATH and FFPROBE_PATH must be provided together");
  }
  if (overrideFfmpeg) {
    if (overrides.source === "pinned") {
      const pinned = await resolvePinnedTools();
      const matchesPinned = overrideFfmpeg === pinned.ffmpeg &&
        overrideFfprobe === pinned.ffprobe &&
        overrides.policyId === pinned.policyId &&
        overrides.expectedRelease === pinned.expectedRelease &&
        overrides.expectedSha256?.ffmpeg === pinned.expectedSha256.ffmpeg &&
        overrides.expectedSha256?.ffprobe === pinned.expectedSha256.ffprobe;
      if (!matchesPinned) throw new TypeError("Injected pinned toolchain does not match the committed policy");
      return pinned;
    }
    if (!path.isAbsolute(overrideFfmpeg) || !path.isAbsolute(overrideFfprobe)) {
      throw new TypeError("FFMPEG_PATH and FFPROBE_PATH overrides must be absolute paths");
    }
    const expectedRelease = overrides.expectedRelease ?? process.env.FFMPEG_RELEASE;
    const expectedSha256 = overrides.expectedSha256 ?? {
      ffmpeg: process.env.FFMPEG_SHA256,
      ffprobe: process.env.FFPROBE_SHA256
    };
    if (!expectedRelease || !expectedSha256?.ffmpeg || !expectedSha256?.ffprobe) {
      throw new TypeError("FFMPEG_PATH/FFPROBE_PATH overrides require FFMPEG_RELEASE, FFMPEG_SHA256, and FFPROBE_SHA256");
    }
    return {
      ffmpeg: overrideFfmpeg,
      ffprobe: overrideFfprobe,
      expectedRelease,
      expectedSha256,
      source: "override"
    };
  }
  return resolvePinnedTools();
}

async function resolvePinnedTools() {
  const policy = JSON.parse(await readFile(POLICY_FILE, "utf8"));
  if (process.platform !== policy.platform || process.arch !== policy.arch) {
    throw new Error(`Pinned renderer toolchain supports only ${policy.platform}/${policy.arch}; got ${process.platform}/${process.arch}`);
  }
  const root = path.join(COMPONENT_ROOT, ".tools", "ffmpeg", policy.id);
  return {
    ffmpeg: path.join(root, policy.files.ffmpeg.path),
    ffprobe: path.join(root, policy.files.ffprobe.path),
    expectedRelease: policy.release,
    expectedSha256: {
      ffmpeg: policy.files.ffmpeg.sha256,
      ffprobe: policy.files.ffprobe.sha256
    },
    policyId: policy.id,
    source: "pinned"
  };
}

export async function preflightTools(tools, options = {}) {
  if (!tools?.ffmpeg || !tools?.ffprobe) throw new TypeError("FFmpeg toolchain paths are required");
  if (!tools.expectedRelease || !isSha256(tools.expectedSha256?.ffmpeg) || !isSha256(tools.expectedSha256?.ffprobe)) {
    throw new TypeError("FFmpeg toolchain preflight requires an expected release and two 64-hex SHA-256 values");
  }
  const [ffmpegSha256, ffprobeSha256] = await Promise.all([
    assertExecutable(tools.ffmpeg, "ffmpeg", tools.expectedSha256?.ffmpeg, options.signal),
    assertExecutable(tools.ffprobe, "ffprobe", tools.expectedSha256?.ffprobe, options.signal)
  ]);
  const runOptions = { timeoutMs: 10000, signal: options.signal };
  const [ffmpegVersion, buildConfiguration, filters, encoders, ffprobeVersion] = await Promise.all([
    run(tools.ffmpeg, ["-version"], runOptions),
    run(tools.ffmpeg, ["-hide_banner", "-buildconf"], runOptions),
    run(tools.ffmpeg, ["-hide_banner", "-filters"], runOptions),
    run(tools.ffmpeg, ["-hide_banner", "-encoders"], runOptions),
    run(tools.ffprobe, ["-version"], runOptions)
  ]);
  const capabilities = validateToolchainCapabilities({
    ffmpegVersion: ffmpegVersion.stdout,
    buildConfiguration: buildConfiguration.stdout,
    filters: filters.stdout,
    encoders: encoders.stdout,
    ffprobeVersion: ffprobeVersion.stdout,
    expectedRelease: tools.expectedRelease
  });
  return {
    ...capabilities,
    source: tools.source ?? "unknown",
    policyId: tools.policyId,
    hashesMatched: true,
    binarySha256: { ffmpeg: ffmpegSha256, ffprobe: ffprobeSha256 }
  };
}

export function validateToolchainCapabilities(outputs) {
  const ffmpeg = parseBinaryVersion(outputs.ffmpegVersion, "ffmpeg");
  const ffprobe = parseBinaryVersion(outputs.ffprobeVersion, "ffprobe");
  assertCapability(ffmpeg.release === ffprobe.release, `ffmpeg ${ffmpeg.release} and ffprobe ${ffprobe.release} do not match`);
  if (outputs.expectedRelease) {
    assertCapability(ffmpeg.release === outputs.expectedRelease, `release ${ffmpeg.release} does not match pinned ${outputs.expectedRelease}`);
  }
  assertCapability(compareVersion(ffmpeg.version, MIN_FFMPEG_VERSION) >= 0, `FFmpeg ${ffmpeg.version.join(".")} is below required 8.1`);

  const ffmpegLibavformat = parseLibraryVersion(outputs.ffmpegVersion, "ffmpeg");
  const ffprobeLibavformat = parseLibraryVersion(outputs.ffprobeVersion, "ffprobe");
  assertCapability(ffmpegLibavformat.join(".") === ffprobeLibavformat.join("."), `libavformat versions do not match: ffmpeg ${ffmpegLibavformat.join(".")}, ffprobe ${ffprobeLibavformat.join(".")}`);
  assertCapability(ffprobeLibavformat[0] >= MIN_LIBAVFORMAT_MAJOR, `libavformat ${ffprobeLibavformat.join(".")} is below required major 62`);

  const missingBuildFlags = REQUIRED_BUILD_FLAGS.filter((flag) => !outputs.buildConfiguration.includes(flag));
  assertCapability(missingBuildFlags.length === 0, `missing build flags: ${missingBuildFlags.join(", ")}`);

  const missingFilters = REQUIRED_FILTERS.filter((name) => !hasListedCapability(outputs.filters, name));
  assertCapability(missingFilters.length === 0, `missing filters: ${missingFilters.join(", ")}`);
  const missingEncoders = REQUIRED_ENCODERS.filter((name) => !hasListedCapability(outputs.encoders, name));
  assertCapability(missingEncoders.length === 0, `missing encoders: ${missingEncoders.join(", ")}`);

  return {
    release: ffmpeg.release,
    ffmpegVersion: ffmpeg.version.join("."),
    libavformatVersion: ffprobeLibavformat.join("."),
    requiredBuildFlags: [...REQUIRED_BUILD_FLAGS],
    requiredFilters: [...REQUIRED_FILTERS],
    requiredEncoders: [...REQUIRED_ENCODERS]
  };
}

function parseBinaryVersion(output, binary) {
  const releaseMatch = output.match(new RegExp(`^${binary} version\\s+(n?\\d+\\.\\d+(?:\\.\\d+)?[^\\s]*)`, "m"));
  assertCapability(releaseMatch, `could not parse the ${binary} release`);
  const versionMatch = releaseMatch[1].match(/^n?(\d+)\.(\d+)(?:\.(\d+))?/);
  assertCapability(versionMatch, `could not parse the ${binary} semantic version`);
  return {
    release: releaseMatch[1],
    version: versionMatch.slice(1, 4).map((value) => Number(value ?? 0))
  };
}

function parseLibraryVersion(output, binary) {
  const match = output.match(/^libavformat\s+(\d+)\.\s*(\d+)\.\s*(\d+)/m);
  assertCapability(match, `could not parse ${binary} libavformat version`);
  return match.slice(1, 4).map(Number);
}

function compareVersion(actual, required) {
  for (let index = 0; index < required.length; index += 1) {
    if (actual[index] !== required[index]) return actual[index] - required[index];
  }
  return 0;
}

function hasListedCapability(output, name) {
  return new RegExp(`^\\s*[.A-Z|]{1,8}\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s`, "m").test(output);
}

function assertCapability(condition, message) {
  if (!condition) throw new Error(`FFmpeg toolchain preflight failed: ${message}`);
}

function isSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

async function assertExecutable(file, label, expectedSha256, signal) {
  if (!path.isAbsolute(file)) throw new Error(`FFmpeg toolchain preflight failed: ${label} path must be absolute`);
  try {
    const metadata = await stat(file);
    if (!metadata.isFile()) throw new Error("not a regular file");
    await access(file, constants.X_OK);
    const { sha256: actualSha256 } = await hashFile(file, { signal });
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
    }
    return actualSha256;
  } catch (error) {
    if (["AbortError", "TimeoutError", "DiskQuotaError"].includes(error.name)) throw error;
    throw new Error(`FFmpeg toolchain preflight failed: ${label} is not an executable file at ${file}: ${error.message}`);
  }
}

export async function run(executable, args, options = {}) {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024;
    const killGraceMs = options.killGraceMs ?? 1000;
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let failure;
    let settled = false;
    let killTimer;
    const terminate = (error) => {
      if (failure || settled) return;
      failure = error;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
      killTimer.unref?.();
    };
    const timer = setTimeout(() => {
      const error = new Error(`${executable} exceeded ${timeoutMs}ms timeout`);
      error.name = "TimeoutError";
      error.code = "RENDER_TIMEOUT";
      terminate(error);
    }, timeoutMs);
    timer.unref?.();
    const abort = () => terminate(abortReason(options.signal));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const collect = (target, observer) => (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes && !failure) {
        const error = new Error(`${executable} exceeded ${maxOutputBytes} byte output limit`);
        error.code = "RENDER_PROCESS_OUTPUT_LIMIT";
        terminate(error);
        return;
      }
      target.push(chunk);
      observer?.(chunk);
    };
    child.stdout.on("data", collect(stdout, options.onStdout));
    child.stderr.on("data", collect(stderr, options.onStderr));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (error.code === "ENOENT") {
        error.message = `${executable} was not found; run npm run toolchain:install or set both explicit tool paths`;
      }
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      };
      if (failure) return reject(failure);
      if (code === 0) return resolve(result);
      const error = new Error(`${executable} exited with code ${code}${signal ? ` (${signal})` : ""}\n${result.stderr}`);
      error.result = result;
      reject(error);
    });
  });
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("Renderer operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}
