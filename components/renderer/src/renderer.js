import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, opendir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeAssCaptions } from "./captions.js";
import { hashFile, hashJson } from "./hash.js";
import { readJson, resolveAssetCatalog, validateManifest } from "./manifest.js";
import { BoundedResourcePool, DiskQuotaError, KeyedMutex } from "./resources.js";
import { preflightTools, resolveTools, run } from "./tools.js";

const MIB = 1024 * 1024;
const DEFAULT_MAX_CONCURRENCY = readPositiveInteger("RENDERER_MAX_CONCURRENCY", 1);
const DEFAULT_DISK_QUOTA_BYTES = readPositiveInteger("RENDERER_DISK_QUOTA_BYTES", 4 * 1024 * MIB);
const DEFAULT_JOB_TIMEOUT_MS = readPositiveInteger("RENDERER_JOB_TIMEOUT_MS", 30 * 60 * 1000);
const MIN_RESERVATION_BYTES = 64 * MIB;

export class RendererWorker {
  #clock;
  #diskQuotaBytes;
  #jobTimeoutMs;
  #locks = new KeyedMutex();
  #pool;

  constructor(options = {}) {
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    this.#diskQuotaBytes = options.diskQuotaBytes ?? DEFAULT_DISK_QUOTA_BYTES;
    this.#jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.#clock = options.clock ?? (() => new Date());
    this.#pool = new BoundedResourcePool({ maxConcurrency, diskQuotaBytes: this.#diskQuotaBytes });
  }

  async render(job) {
    const timeoutMs = job.timeoutMs ?? this.#jobTimeoutMs;
    const context = createJobContext(job.signal, timeoutMs);
    let attempt = createAttempt(job.manifest, job.attemptId, this.#clock, job.attemptStartedAt);
    try {
      throwIfAborted(context.signal);
      try {
        validateManifest(job.manifest);
      } catch (error) {
        error.stage ??= "manifest_validation";
        throw error;
      }
      attempt ??= createAttempt(job.manifest, job.attemptId, this.#clock, job.attemptStartedAt);
      if (typeof job.outputFile !== "string" || path.extname(job.outputFile).toLowerCase() !== ".mp4") {
        const error = new TypeError("renderer output must use the .mp4 extension");
        error.stage = "output_contract";
        throw error;
      }
      const outputFile = path.resolve(job.outputFile);
      try {
        throwIfAborted(context.signal);
        await validateResolvedAssets(job.assets, job.manifest, context.signal);
      } catch (error) {
        error.stage ??= "asset_validation";
        throw error;
      }
      const reservationBytes = job.reservationBytes ?? estimateReservationBytes(job.manifest);
      return await this.#locks.run(outputFile, context.signal, () => this.#pool.run(
        { reservationBytes, signal: context.signal },
        () => performRender({
          ...job,
          outputFile,
          signal: context.signal,
          controller: context.controller,
          reservationBytes,
          attempt,
          clock: this.#clock
        })
      ));
    } catch (error) {
      throw attempt ? attachFailureReceipt(error, attempt, this.#clock, error.stage ?? "queue") : error;
    } finally {
      context.cleanup();
    }
  }

  resourceSnapshot() {
    return this.#pool.snapshot();
  }
}

const defaultWorker = new RendererWorker();

export async function renderFromFiles({ manifestFile, assetCatalogFile, signal, timeoutMs = DEFAULT_JOB_TIMEOUT_MS, ...options }) {
  const context = createJobContext(signal, timeoutMs);
  const clock = () => new Date();
  let attempt;
  let stage = "manifest_read";
  try {
    throwIfAborted(context.signal);
    const rawManifest = await readJson(manifestFile, { signal: context.signal });
    attempt = createAttempt(rawManifest, options.attemptId, clock);
    stage = "manifest_validation";
    const manifest = validateManifest(rawManifest);
    stage = "asset_catalog";
    const assets = await resolveAssetCatalog(assetCatalogFile, manifest, { signal: context.signal });
    throwIfAborted(context.signal);
    const remainingMs = Math.max(1, context.deadlineAt - Date.now());
    stage = "queue";
    return render({
      ...options,
      manifest,
      assets,
      signal: context.signal,
      timeoutMs: remainingMs,
      attemptId: attempt?.id ?? options.attemptId,
      attemptStartedAt: attempt?.startedAt
    });
  } catch (error) {
    error.stage ??= stage;
    throw attempt ? attachFailureReceipt(error, attempt, clock, error.stage) : error;
  } finally {
    context.cleanup();
  }
}

export async function render(options) {
  return defaultWorker.render(options);
}

async function performRender({ manifest, assets, outputFile, tools: toolOverrides, signal, controller, reservationBytes, attempt, clock }) {
  const outputDir = path.dirname(outputFile);
  const workRoot = path.join(outputDir, ".renderer-work");
  await mkdir(outputDir, { recursive: true });
  await mkdir(workRoot, { recursive: true });
  const workDir = await mkdtemp(path.join(workRoot, `${manifest.renderId}-`));
  const monitor = startQuotaMonitor(workDir, reservationBytes, controller);
  let monitorStopped = false;
  let preserveWorkDir = false;
  let stage = "toolchain_preflight";
  try {
    signal.throwIfAborted();
    const tools = await resolveTools(toolOverrides);
    const toolchain = await preflightTools(tools, { signal });

    stage = "source_validation";
    const sources = await validateSourceMedia({ assets, manifest, tools, signal });
    await monitor.check();

    const stagedOutput = path.join(workDir, "output.mp4");
    const stagedThumbnail = path.join(workDir, "output.thumbnail.jpg");
    const stagedMetadata = path.join(workDir, "output.metadata.json");
    const stagedReceipt = path.join(workDir, "output.receipt.json");
    const captionsFile = path.join(workDir, "captions.ass");

    stage = "render";
    await writeAssCaptions(captionsFile, manifest);
    signal.throwIfAborted();
    await run(tools.ffmpeg, buildRenderCommand({ manifest, assets, outputFile: stagedOutput, captionsFile }), { signal });
    await monitor.check();

    stage = "thumbnail";
    await run(tools.ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-xerror", "-y",
      "-ss", seconds(manifest.thumbnail.atMs), "-i", stagedOutput,
      "-frames:v", "1",
      "-vf", `scale=${manifest.thumbnail.width}:${manifest.thumbnail.height}:force_original_aspect_ratio=decrease,pad=${manifest.thumbnail.width}:${manifest.thumbnail.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
      stagedThumbnail
    ], { signal });
    await monitor.check();

    stage = "output_validation";
    const validation = await validateOutput({
      mediaFile: stagedOutput,
      thumbnailFile: stagedThumbnail,
      manifest,
      tools,
      signal,
      preflight: false
    });

    stage = "hashing";
    const [mediaFileInfo, thumbnailFileInfo] = await Promise.all([
      hashFile(stagedOutput, { signal }),
      hashFile(stagedThumbnail, { signal })
    ]);
    const thumbnailFile = replaceExtension(outputFile, ".thumbnail.jpg");
    const metadataFile = replaceExtension(outputFile, ".metadata.json");
    const receiptFile = replaceExtension(outputFile, ".receipt.json");
    const videoProbe = validation.probe.streams.find((stream) => stream.type === "video");
    const audioProbe = validation.probe.streams.find((stream) => stream.type === "audio");
    const metadata = {
      metadataVersion: "1.0",
      renderId: manifest.renderId,
      manifestVersion: manifest.schemaVersion,
      template: manifest.template,
      toolchain,
      sources,
      output: {
        registrationStatus: "pending_registration",
        suggestedAssetId: `render-${manifest.renderId}`,
        file: path.basename(outputFile),
        persistedLocalPath: outputFile,
        mimeType: "video/mp4",
        bytes: mediaFileInfo.bytes,
        sha256: mediaFileInfo.sha256,
        width: videoProbe.width,
        height: videoProbe.height,
        durationMs: Math.round(validation.probe.durationSeconds * 1000),
        fps: parseRate(videoProbe.frameRate),
        videoCodec: videoProbe.codec,
        pixelFormat: videoProbe.pixelFormat,
        audioCodec: audioProbe.codec,
        audioSampleRate: audioProbe.sampleRate,
        audioChannels: audioProbe.channels,
        probe: validation.probe,
        audioAnalysis: validation.audioAnalysis
      },
      thumbnail: {
        registrationStatus: "pending_registration",
        suggestedAssetId: `thumbnail-${manifest.renderId}`,
        file: path.basename(thumbnailFile),
        persistedLocalPath: thumbnailFile,
        mimeType: "image/jpeg",
        bytes: thumbnailFileInfo.bytes,
        sha256: thumbnailFileInfo.sha256,
        width: validation.thumbnailProbe.streams[0].width,
        height: validation.thumbnailProbe.streams[0].height,
        probe: validation.thumbnailProbe
      },
      validation: {
        passed: true,
        durationToleranceMs: validation.durationToleranceMs,
        fullDecodePassed: true
      }
    };
    await writeFile(stagedMetadata, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    const metadataFileInfo = await hashFile(stagedMetadata, { signal });
    const receipt = {
      schemaVersion: "1.0",
      render: {
        renderId: manifest.renderId,
        manifestVersion: manifest.schemaVersion,
        manifestSha256: attempt.manifestSha256,
        template: manifest.template
      },
      attempt: {
        attemptId: attempt.id,
        outcome: "succeeded",
        startedAt: attempt.startedAt,
        completedAt: isoTime(clock())
      },
      toolchain: {
        source: toolchain.source,
        policyId: toolchain.policyId,
        release: toolchain.release,
        binarySha256: toolchain.binarySha256
      },
      sources: sources.map(({ assetId, kind, bytes, sha256, actualFormat, actualCodec, fullDecodePassed }) => ({
        assetId, kind, bytes, sha256, actualFormat, actualCodec, fullDecodePassed
      })),
      outputs: [
        artifactReceipt("media", outputFile, "video/mp4", mediaFileInfo),
        artifactReceipt("thumbnail", thumbnailFile, "image/jpeg", thumbnailFileInfo),
        artifactReceipt("metadata", metadataFile, "application/json", metadataFileInfo)
      ],
      validation: {
        probePassed: true,
        fullDecodePassed: true,
        audioPassed: true
      },
      publication: { committed: true, commitMarker: path.basename(receiptFile) }
    };
    await writeFile(stagedReceipt, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await monitor.check();
    signal.throwIfAborted();

    stage = "publication";
    await monitor.stop();
    monitorStopped = true;
    await publishArtifacts({
      workDir,
      signal,
      artifacts: [
        { staged: stagedOutput, final: outputFile },
        { staged: stagedThumbnail, final: thumbnailFile },
        { staged: stagedMetadata, final: metadataFile },
        { staged: stagedReceipt, final: receiptFile }
      ]
    });
    return { outputFile, thumbnailFile, metadataFile, receiptFile, metadata, receipt };
  } catch (error) {
    if (controller.signal.aborted && isControlFailure(controller.signal.reason) && error.code !== "RENDER_PUBLICATION_ROLLBACK_FAILED") {
      error = controller.signal.reason;
    }
    if (error.code === "RENDER_PUBLICATION_ROLLBACK_FAILED") preserveWorkDir = true;
    error.stage ??= stage;
    throw error;
  } finally {
    if (!monitorStopped) await monitor.stop();
    if (!preserveWorkDir) {
      await rm(workDir, { recursive: true, force: true });
      await rmdir(workRoot).catch((error) => {
        if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
      });
    }
  }
}

function buildRenderCommand({ manifest, assets, outputFile, captionsFile }) {
  const args = ["-hide_banner", "-loglevel", "error", "-xerror", "-y"];
  const inputAssets = [];
  for (const scene of manifest.scenes) {
    const asset = requiredAsset(assets, scene.assetId);
    const duration = scene.endMs - scene.startMs;
    if (asset.kind === "image") {
      args.push("-loop", "1", "-framerate", String(manifest.output.fps), "-t", seconds(duration), "-i", asset.path);
    } else {
      args.push("-ss", seconds(scene.trimStartMs), "-t", seconds(duration), "-i", asset.path);
    }
    inputAssets.push({ lane: "scene", value: scene, asset });
  }
  for (const lane of ["voice", "music"]) {
    for (const clip of manifest.audio[lane]) {
      const asset = requiredAsset(assets, clip.assetId);
      args.push("-i", asset.path);
      inputAssets.push({ lane, value: clip, asset });
    }
  }
  const filters = buildFilters(manifest, inputAssets, captionsFile);
  args.push(
    "-filter_complex", filters,
    "-map", "[vout]", "-map", "[aout]",
    "-t", seconds(manifest.output.durationMs),
    "-r", String(manifest.output.fps),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
    "-pix_fmt", manifest.output.pixelFormat,
    "-c:a", "aac", "-ar", String(manifest.output.audioSampleRate), "-ac", String(manifest.output.audioChannels), "-b:a", "160k",
    "-movflags", "+faststart",
    outputFile
  );
  return args;
}

function buildFilters(manifest, inputs, captionsFile) {
  const filters = [];
  const { width, height, fps, durationMs } = manifest.output;
  filters.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${seconds(durationMs)},settb=AVTB,setpts=PTS-STARTPTS[base]`);
  for (let index = 0; index < manifest.scenes.length; index += 1) {
    const scene = manifest.scenes[index];
    const clipDuration = seconds(scene.endMs - scene.startMs);
    const scale = scene.fit === "cover"
      ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}:(iw-ow)*${scene.focalPoint.x}:(ih-oh)*${scene.focalPoint.y}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`;
    const fade = scene.transition.type === "crossfade"
      ? `,fade=t=in:st=0:d=${seconds(scene.transition.durationMs)}:alpha=1`
      : "";
    filters.push(
      `[${index}:v]${scale},setsar=1,fps=${fps},format=yuva420p,trim=duration=${clipDuration},` +
      `settb=AVTB,setpts=PTS-STARTPTS${fade},setpts=PTS+${seconds(scene.startMs)}/TB[v${index}]`
    );
  }
  let videoLabel = "base";
  for (let index = 0; index < manifest.scenes.length; index += 1) {
    const next = `vo${index}`;
    filters.push(`[${videoLabel}][v${index}]overlay=eof_action=pass:shortest=0:repeatlast=0:format=auto[${next}]`);
    videoLabel = next;
  }
  const subtitlePath = escapeFilterValue(captionsFile);
  const subtitleFilter = manifest.captions.length > 0 ? `,subtitles=filename='${subtitlePath}'` : "";
  filters.push(`[${videoLabel}]trim=duration=${seconds(durationMs)},setpts=PTS-STARTPTS${subtitleFilter},format=yuv420p[vout]`);

  const audioLabels = [];
  for (let index = manifest.scenes.length; index < inputs.length; index += 1) {
    const { value } = inputs[index];
    const label = `a${index}`;
    const clipDuration = seconds(value.endMs - value.startMs);
    const trimEnd = seconds(value.trimStartMs + value.endMs - value.startMs);
    filters.push(
      `[${index}:a]atrim=start=${seconds(value.trimStartMs)}:end=${trimEnd},asetpts=PTS-STARTPTS,` +
      `aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
      `volume=${value.gainDb}dB,atrim=duration=${clipDuration},adelay=${value.startMs}|${value.startMs}[${label}]`
    );
    audioLabels.push(`[${label}]`);
  }
  if (audioLabels.length === 0) {
    filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${seconds(durationMs)}[amixed]`);
  } else if (audioLabels.length === 1) {
    filters.push(`${audioLabels[0]}anull[amixed]`);
  } else {
    const left = Array.from({ length: audioLabels.length }, (_, index) => `c${index * 2}`).join("+");
    const right = Array.from({ length: audioLabels.length }, (_, index) => `c${index * 2 + 1}`).join("+");
    filters.push(`${audioLabels.join("")}amerge=inputs=${audioLabels.length}[amerge]`);
    filters.push(`[amerge]pan=stereo|c0=${left}|c1=${right}[amixed]`);
  }
  const wholeAudioSamples = Math.ceil(durationMs * 48);
  filters.push(
    `[amixed]alimiter=limit=0.95,loudnorm=I=${manifest.audio.targetLufs}:TP=${manifest.audio.truePeakDb}:LRA=11,` +
    `aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
    `apad=whole_len=${wholeAudioSamples},atrim=duration=${seconds(durationMs)},asetpts=PTS-STARTPTS[aout]`
  );
  return filters.join(";");
}

export async function validateOutput({ mediaFile, thumbnailFile, manifest, tools: suppliedTools, signal, preflight = true }) {
  const tools = suppliedTools ?? await resolveTools();
  if (preflight) await preflightTools(tools, { signal });
  const probe = await probeMedia(tools.ffprobe, mediaFile, signal);
  assertOutput(probe.format.format_name.split(",").includes("mp4"), `container format ${probe.format.format_name} is not MP4`);
  const videos = probe.streams.filter((stream) => stream.codec_type === "video");
  const audios = probe.streams.filter((stream) => stream.codec_type === "audio");
  assertOutput(videos.length === 1, `expected one video stream, got ${videos.length}`);
  assertOutput(audios.length === 1, `expected one audio stream, got ${audios.length}`);
  const video = videos[0];
  const audio = audios[0];
  assertOutput(video.width === manifest.output.width && video.height === manifest.output.height, `resolution is ${video.width}x${video.height}`);
  assertOutput(video.codec_name === "h264", `video codec is ${video.codec_name}`);
  assertOutput(video.pix_fmt === "yuv420p", `pixel format is ${video.pix_fmt}`);
  assertOutput(Math.abs(parseRate(video.avg_frame_rate) - manifest.output.fps) < 0.001, `frame rate is ${video.avg_frame_rate}`);
  assertOutput(audio.codec_name === "aac", `audio codec is ${audio.codec_name}`);
  assertOutput(Number(audio.sample_rate) === 48000, `audio sample rate is ${audio.sample_rate}`);
  assertOutput(audio.channels === 2, `audio channels is ${audio.channels}`);
  const durationToleranceMs = Math.max(50, 1000 / manifest.output.fps);
  const actualDurationMs = Number(probe.format.duration) * 1000;
  assertOutput(Math.abs(actualDurationMs - manifest.output.durationMs) <= durationToleranceMs, `duration ${actualDurationMs}ms differs from manifest ${manifest.output.durationMs}ms`);
  await run(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-xerror", "-i", mediaFile, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], { signal });

  const thumbnailProbe = await probeMedia(tools.ffprobe, thumbnailFile, signal);
  const thumbnailVideo = thumbnailProbe.streams.find((stream) => stream.codec_type === "video");
  assertOutput(thumbnailVideo, "thumbnail has no video/image stream");
  assertOutput(thumbnailVideo.width === manifest.thumbnail.width && thumbnailVideo.height === manifest.thumbnail.height, "thumbnail dimensions do not match manifest");
  assertOutput((await stat(thumbnailFile)).size > 0, "thumbnail is empty");
  const audioAnalysis = await analyzeAudio(tools.ffmpeg, mediaFile, signal);
  assertOutput(Number.isFinite(audioAnalysis.integratedLufs), "integrated loudness could not be measured");
  assertOutput(Number.isFinite(audioAnalysis.truePeakDb), "true peak could not be measured");
  assertOutput(Math.abs(audioAnalysis.integratedLufs - manifest.audio.targetLufs) <= 2, `integrated loudness ${audioAnalysis.integratedLufs} LUFS misses target ${manifest.audio.targetLufs}`);
  assertOutput(audioAnalysis.truePeakDb <= manifest.audio.truePeakDb + 0.5, `true peak ${audioAnalysis.truePeakDb} dB exceeds target ${manifest.audio.truePeakDb}`);
  return { probe: compactProbe(probe), thumbnailProbe: compactProbe(thumbnailProbe), audioAnalysis, durationToleranceMs };
}

async function probeMedia(ffprobe, file, signal) {
  const result = await run(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { signal });
  return JSON.parse(result.stdout);
}

async function validateSourceMedia({ assets, manifest, tools, signal }) {
  const receipts = [];
  const uniqueAssetIds = new Set([
    ...manifest.scenes.map((scene) => scene.assetId),
    ...manifest.audio.voice.map((clip) => clip.assetId),
    ...manifest.audio.music.map((clip) => clip.assetId)
  ]);
  for (const assetId of uniqueAssetIds) {
    signal.throwIfAborted();
    const asset = requiredAsset(assets, assetId);
    const probe = await probeMedia(tools.ffprobe, asset.path, signal);
    const streamType = asset.kind === "audio" ? "audio" : "video";
    assertSource(probe.streams.some((stream) => stream.codec_type === streamType), `${assetId} has no ${streamType} stream`);
    assertDeclaredMimeMatchesProbe(asset, probe);
    const sourceDurationMs = Number(probe.format.duration) * 1000;
    if (asset.kind !== "image") assertSource(Number.isFinite(sourceDurationMs) && sourceDurationMs > 0, `${assetId} has no positive duration`);
    for (const scene of manifest.scenes.filter((item) => item.assetId === assetId)) {
      if (asset.kind === "image") {
        assertSource(scene.trimStartMs === 0, `${assetId} image trimStartMs must be 0`);
      } else {
        assertSource(scene.trimStartMs + scene.endMs - scene.startMs <= sourceDurationMs + 1, `${assetId} scene trim exceeds source duration`);
      }
    }
    for (const clip of [...manifest.audio.voice, ...manifest.audio.music].filter((item) => item.assetId === assetId)) {
      assertSource(clip.trimStartMs + clip.endMs - clip.startMs <= sourceDurationMs + 1, `${assetId} audio trim exceeds source duration`);
    }
    const streamSpecifier = streamType === "audio" ? "a" : "v";
    const decodeArgs = ["-hide_banner", "-loglevel", "error", "-xerror", "-i", asset.path, "-map", `0:${streamSpecifier}:0`];
    if (asset.kind === "image") decodeArgs.push("-frames:v", "1");
    decodeArgs.push("-f", "null", "-");
    await run(tools.ffmpeg, decodeArgs, { signal });
    const fileInfo = await hashFile(asset.path, { signal });
    receipts.push({
      assetId,
      kind: asset.kind,
      declaredMimeType: asset.mimeType,
      actualFormat: probe.format.format_name,
      actualCodec: probe.streams.find((stream) => stream.codec_type === streamType).codec_name,
      persisted: true,
      bytes: fileInfo.bytes,
      sha256: fileInfo.sha256,
      fullDecodePassed: true,
      probe: compactProbe(probe)
    });
  }
  return receipts;
}

function assertDeclaredMimeMatchesProbe(asset, probe) {
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const formats = new Set(probe.format.format_name.split(","));
  const supported = {
    "image/x-portable-pixmap": () => video?.codec_name === "ppm",
    "image/png": () => video?.codec_name === "png",
    "image/jpeg": () => video?.codec_name === "mjpeg",
    "image/webp": () => video?.codec_name === "webp",
    "video/mp4": () => formats.has("mp4"),
    "audio/wav": () => formats.has("wav"),
    "audio/mpeg": () => formats.has("mp3"),
    "audio/mp4": () => formats.has("mp4")
  };
  assertSource(Boolean(supported[asset.mimeType]), `${asset.assetId} uses unsupported declared MIME ${asset.mimeType}`);
  assertSource(supported[asset.mimeType](), `${asset.assetId} declared MIME ${asset.mimeType} does not match actual media`);
}

async function analyzeAudio(ffmpeg, file, signal) {
  const result = await run(ffmpeg, ["-hide_banner", "-nostats", "-xerror", "-i", file, "-map", "0:a:0", "-filter:a", "ebur128=peak=true", "-f", "null", "-"], { signal });
  const summary = result.stderr.slice(result.stderr.lastIndexOf("Summary:"));
  const integrated = summary.match(/I:\s+(-?\d+(?:\.\d+)?) LUFS/);
  const peak = summary.match(/Peak:\s+(-?\d+(?:\.\d+)?) dBFS/);
  return {
    integratedLufs: integrated ? Number(integrated[1]) : Number.NaN,
    truePeakDb: peak ? Number(peak[1]) : Number.NaN
  };
}

function compactProbe(probe) {
  return {
    durationSeconds: Number(probe.format.duration),
    formatName: probe.format.format_name,
    streams: probe.streams.map((stream) => ({
      index: stream.index,
      type: stream.codec_type,
      codec: stream.codec_name,
      profile: stream.profile,
      pixelFormat: stream.pix_fmt,
      width: stream.width,
      height: stream.height,
      frameRate: stream.avg_frame_rate,
      sampleRate: stream.sample_rate ? Number(stream.sample_rate) : undefined,
      channels: stream.channels,
      channelLayout: stream.channel_layout,
      durationSeconds: stream.duration ? Number(stream.duration) : undefined
    }))
  };
}

export async function publishArtifacts({ workDir, artifacts, signal, renameFile = rename, removeFile = rm }) {
  const backupDir = path.join(workDir, "backups");
  await mkdir(backupDir);
  const backups = [];
  const published = [];
  try {
    for (const artifact of artifacts) {
      if (await exists(artifact.final) && !(await stat(artifact.final)).isFile()) {
        throw new Error(`Renderer publication target is not a regular file: ${path.basename(artifact.final)}`);
      }
    }
    const backupOrder = [artifacts.at(-1), ...artifacts.slice(0, -1)];
    for (const artifact of backupOrder) {
      throwIfAborted(signal);
      if (await exists(artifact.final)) {
        const index = artifacts.indexOf(artifact);
        const backup = path.join(backupDir, `${index}-${path.basename(artifact.final)}`);
        await renameFile(artifact.final, backup);
        backups.push({ backup, final: artifact.final });
      }
    }
    for (const artifact of artifacts) {
      throwIfAborted(signal);
      await renameFile(artifact.staged, artifact.final);
      published.push(artifact.final);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const file of published.reverse()) {
      await removeFile(file, { force: true }).catch((rollbackError) => rollbackErrors.push(rollbackError));
    }
    for (const item of backups.reverse()) {
      await renameFile(item.backup, item.final).catch((rollbackError) => rollbackErrors.push(rollbackError));
    }
    if (rollbackErrors.length > 0) {
      const aggregate = new AggregateError([error, ...rollbackErrors], "Renderer publication rollback failed", { cause: error });
      aggregate.code = "RENDER_PUBLICATION_ROLLBACK_FAILED";
      aggregate.recoveryDirectory = workDir;
      throw aggregate;
    }
    throw error;
  }
}

function startQuotaMonitor(directory, quotaBytes, controller) {
  let stopped = false;
  let currentCheck;
  const check = async () => {
    if (stopped || controller.signal.aborted) return;
    const bytes = await directorySize(directory);
    if (stopped || controller.signal.aborted) return;
    if (bytes > quotaBytes) {
      controller.abort(new DiskQuotaError(`Renderer staging used ${bytes} bytes, exceeding reservation ${quotaBytes}`));
      throw controller.signal.reason;
    }
  };
  const timer = setInterval(() => {
    if (currentCheck || stopped) return;
    currentCheck = check().catch((error) => {
      if (!controller.signal.aborted) controller.abort(error);
    }).finally(() => { currentCheck = undefined; });
  }, 50);
  timer.unref?.();
  return {
    check,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await currentCheck;
    }
  };
}

async function directorySize(directory) {
  let bytes = 0;
  const entries = await opendir(directory);
  for await (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) bytes += await directorySize(file);
    else if (entry.isFile()) bytes += (await stat(file)).size;
  }
  return bytes;
}

function createJobContext(externalSignal, timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive safe integer");
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const abort = () => controller.abort(abortError(externalSignal.reason));
  externalSignal?.addEventListener("abort", abort, { once: true });
  if (externalSignal?.aborted) abort();
  const timer = setTimeout(() => {
    const error = new Error(`Renderer job exceeded ${timeoutMs}ms timeout`);
    error.name = "TimeoutError";
    error.code = "RENDER_TIMEOUT";
    controller.abort(error);
  }, timeoutMs);
  timer.unref?.();
  return {
    controller,
    deadlineAt,
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abort);
    }
  };
}

function createAttempt(manifest, attemptId, clock, startedAt) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  if (manifest.schemaVersion !== "1.0" || typeof manifest.renderId !== "string" || !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(manifest.renderId)) {
    return undefined;
  }
  try {
    return {
      id: attemptId ?? randomUUID(),
      renderId: manifest.renderId,
      manifestVersion: manifest.schemaVersion,
      manifestSha256: hashJson(manifest),
      startedAt: startedAt ?? isoTime(clock())
    };
  } catch {
    return undefined;
  }
}

function attachFailureReceipt(error, attempt, clock, stage) {
  if (!(error instanceof Error)) error = new Error("Renderer job failed");
  if (error.receipt) return error;
  const cancelled = error.name === "AbortError" || error.code === "ABORT_ERR";
  const expired = error.name === "TimeoutError" || error.code === "RENDER_TIMEOUT";
  error.receipt = {
    schemaVersion: "1.0",
    render: {
      renderId: attempt.renderId,
      manifestVersion: attempt.manifestVersion,
      manifestSha256: attempt.manifestSha256
    },
    attempt: {
      attemptId: attempt.id,
      outcome: cancelled ? "cancelled" : expired ? "expired" : "failed",
      startedAt: attempt.startedAt,
      completedAt: isoTime(clock())
    },
    error: {
      code: stableErrorCode(error),
      stage
    },
    publication: { committed: false }
  };
  return error;
}

function stableErrorCode(error) {
  if (error.code === "RENDER_PUBLICATION_ROLLBACK_FAILED") return "RENDER_PUBLICATION_ROLLBACK_FAILED";
  if (error.code === "RENDER_DISK_QUOTA_EXCEEDED" || error instanceof DiskQuotaError) return "RENDER_DISK_QUOTA_EXCEEDED";
  if (error.name === "TimeoutError" || error.code === "RENDER_TIMEOUT") return "RENDER_TIMEOUT";
  if (error.name === "AbortError" || error.code === "ABORT_ERR") return "RENDER_CANCELLED";
  if (error.stage === "source_validation") return "RENDER_SOURCE_INVALID";
  if (error.stage === "output_validation") return "RENDER_OUTPUT_INVALID";
  return "RENDER_FAILED";
}

function isControlFailure(error) {
  return error instanceof Error && ["AbortError", "TimeoutError", "DiskQuotaError"].includes(error.name);
}

function artifactReceipt(role, file, mimeType, fileInfo) {
  return { role, file: path.basename(file), mimeType, bytes: fileInfo.bytes, sha256: fileInfo.sha256 };
}

function estimateReservationBytes(manifest) {
  const seconds = manifest.output.durationMs / 1000;
  const pixelBudget = manifest.output.width * manifest.output.height * manifest.output.fps * seconds * 0.5;
  return Math.max(MIN_RESERVATION_BYTES, Math.ceil(pixelBudget + 32 * MIB));
}

function requiredAsset(assets, assetId) {
  const asset = assets.get(assetId);
  if (!asset) throw new Error(`assetId ${assetId} was not resolved`);
  return asset;
}

async function validateResolvedAssets(assets, manifest, signal) {
  if (!(assets instanceof Map)) throw new TypeError("resolved assets must be a Map");
  const references = new Set([
    ...manifest.scenes.map((scene) => scene.assetId),
    ...manifest.audio.voice.map((clip) => clip.assetId),
    ...manifest.audio.music.map((clip) => clip.assetId)
  ]);
  for (const assetId of references) {
    throwIfAborted(signal);
    const asset = requiredAsset(assets, assetId);
    if (asset.persisted !== true) throw new TypeError(`assetId ${assetId} is not persisted`);
    if (!["image", "video", "audio"].includes(asset.kind)) throw new TypeError(`assetId ${assetId} has an invalid kind`);
    if (typeof asset.path !== "string" || !path.isAbsolute(asset.path) || /^[a-z][a-z0-9+.-]*:\/\//i.test(asset.path)) {
      throw new TypeError(`assetId ${assetId} must use an absolute controlled local path`);
    }
    if (typeof asset.assetRoot !== "string" || !path.isAbsolute(asset.assetRoot)) {
      throw new TypeError(`assetId ${assetId} is missing its controlled assetRoot`);
    }
    const [root, file] = await Promise.all([realpath(asset.assetRoot), realpath(asset.path)]);
    throwIfAborted(signal);
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new TypeError(`assetId ${assetId} escapes its controlled assetRoot`);
    if (!(await stat(file)).isFile()) throw new TypeError(`assetId ${assetId} is not a regular file`);
  }
}

function escapeFilterValue(value) {
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:").replaceAll("'", "\\'").replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function parseRate(value) {
  const [numerator, denominator] = value.split("/").map(Number);
  return numerator / denominator;
}

function seconds(milliseconds) {
  return (milliseconds / 1000).toFixed(3);
}

function replaceExtension(file, suffix) {
  return file.slice(0, file.length - path.extname(file).length) + suffix;
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function isoTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) throw new TypeError("clock must return a valid Date-compatible value");
  return date.toISOString();
}

function abortError(cause) {
  const error = new Error("Renderer operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  if (cause !== undefined) error.cause = cause;
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (["AbortError", "TimeoutError", "DiskQuotaError"].includes(signal.reason?.name)) throw signal.reason;
  throw abortError(signal.reason);
}

function readPositiveInteger(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return parsed;
}

function assertOutput(condition, message) {
  if (!condition) throw new Error(`Rendered output validation failed: ${message}`);
}

function assertSource(condition, message) {
  if (!condition) throw new Error(`Source asset validation failed: ${message}`);
}
