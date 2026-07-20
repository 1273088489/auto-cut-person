import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import { run } from "../src/tools.js";

const componentRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(await readFile(path.join(componentRoot, "toolchain", "linux-x64.json"), "utf8"));
const toolchainTimeoutMs = boundedTimeout(process.env.RENDERER_TOOLCHAIN_TIMEOUT_MS ?? "600000");

if (process.platform !== policy.platform || process.arch !== policy.arch) {
  throw new Error(`Pinned renderer toolchain supports only ${policy.platform}/${policy.arch}; got ${process.platform}/${process.arch}`);
}

const toolsRoot = path.join(componentRoot, ".tools", "ffmpeg");
const target = path.join(toolsRoot, policy.id);
if (await isInstalled(target)) {
  process.stdout.write(`Renderer toolchain already installed: ${target}\n`);
  process.exit(0);
}

await mkdir(toolsRoot, { recursive: true });
const staging = path.join(toolsRoot, `.staging-${process.pid}`);
await rm(staging, { recursive: true, force: true });
await mkdir(staging, { recursive: true });

try {
  const suppliedArchive = process.env.RENDERER_TOOLCHAIN_ARCHIVE;
  const archive = suppliedArchive
    ? path.resolve(suppliedArchive)
    : path.join(staging, policy.archive.file);
  if (!suppliedArchive) {
    await run("curl", [
      "--fail", "--location", "--retry", "3", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2",
      "--max-filesize", String(140 * 1024 * 1024),
      "--output", archive, policy.source.url
    ], { timeoutMs: toolchainTimeoutMs, maxOutputBytes: 256 * 1024 });
  }
  await verifyFile(archive, policy.archive.bytes, policy.archive.sha256, "toolchain archive");
  const members = [policy.files.ffmpeg.path, policy.files.ffprobe.path, policy.files.license.path]
    .map((member) => `${policy.archive.rootDirectory}/${member}`);
  await run("tar", ["-xJf", archive, "-C", staging, ...members], {
    timeoutMs: toolchainTimeoutMs,
    maxOutputBytes: 256 * 1024
  });
  const extracted = path.join(staging, policy.archive.rootDirectory);
  await verifyFile(path.join(extracted, policy.files.ffmpeg.path), undefined, policy.files.ffmpeg.sha256, "ffmpeg binary");
  await verifyFile(path.join(extracted, policy.files.ffprobe.path), undefined, policy.files.ffprobe.sha256, "ffprobe binary");
  await verifyFile(path.join(extracted, policy.files.license.path), policy.files.license.bytes, policy.files.license.sha256, "license file");
  await chmod(path.join(extracted, policy.files.ffmpeg.path), 0o755);
  await chmod(path.join(extracted, policy.files.ffprobe.path), 0o755);
  await rename(extracted, target);
  process.stdout.write(`Installed renderer toolchain ${policy.release} at ${target}\n`);
} finally {
  await rm(staging, { recursive: true, force: true });
}

async function isInstalled(directory) {
  try {
    const directoryMetadata = await lstat(directory);
    if (!directoryMetadata.isDirectory()) throw new Error("installation target is not a directory");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new Error(`Existing renderer toolchain is invalid; remove ${directory} after review: ${error.message}`);
  }
  try {
    await Promise.all([
      verifyFile(path.join(directory, policy.files.ffmpeg.path), undefined, policy.files.ffmpeg.sha256, "ffmpeg binary"),
      verifyFile(path.join(directory, policy.files.ffprobe.path), undefined, policy.files.ffprobe.sha256, "ffprobe binary"),
      verifyFile(path.join(directory, policy.files.license.path), policy.files.license.bytes, policy.files.license.sha256, "license file")
    ]);
    return true;
  } catch (error) {
    throw new Error(`Existing renderer toolchain is invalid; remove ${directory} after review: ${error.message}`);
  }
}

async function verifyFile(file, expectedBytes, expectedSha256, label) {
  const metadata = await lstat(file);
  if (!metadata.isFile()) throw new Error(`${label} is not a regular file: ${file}`);
  if (expectedBytes !== undefined && metadata.size !== expectedBytes) {
    throw new Error(`${label} size mismatch: expected ${expectedBytes}, got ${metadata.size}`);
  }
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), new Writable({ write(chunk, encoding, done) { hash.update(chunk); done(); } }));
  const actual = hash.digest("hex");
  if (actual !== expectedSha256) throw new Error(`${label} SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
}

function boundedTimeout(value) {
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 120_000 || timeoutMs > 600_000) {
    throw new Error("RENDERER_TOOLCHAIN_TIMEOUT_MS must be between 120000 and 600000");
  }
  return timeoutMs;
}
