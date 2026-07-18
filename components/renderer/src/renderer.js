import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeAssCaptions } from "./captions.js";
import { readJson, resolveAssetCatalog, validateManifest } from "./manifest.js";
import { preflightTools, resolveTools, run } from "./tools.js";

export async function renderFromFiles({ manifestFile, assetCatalogFile, outputFile, tools: toolOverrides }) {
  const manifest = validateManifest(await readJson(manifestFile));
  const assets = await resolveAssetCatalog(assetCatalogFile, manifest);
  return render({ manifest, assets, outputFile, tools: toolOverrides });
}

export async function render({ manifest, assets, outputFile, tools: toolOverrides }) {
  validateManifest(manifest);
  if (path.extname(outputFile).toLowerCase() !== ".mp4") throw new TypeError("renderer output must use the .mp4 extension");
  await validateResolvedAssets(assets, manifest);
  const tools = await resolveTools(toolOverrides);
  const toolchain = await preflightTools(tools);
  const sources = await validateSourceMedia({ assets, manifest, tools });
  const absoluteOutput = path.resolve(outputFile);
  const workDir = path.join(path.dirname(absoluteOutput), ".renderer-work", manifest.renderId);
  await mkdir(workDir, { recursive: true });
  await mkdir(path.dirname(absoluteOutput), { recursive: true });
  const captionsFile = path.join(workDir, "captions.ass");
  await writeAssCaptions(captionsFile, manifest);
  const command = buildRenderCommand({ manifest, assets, outputFile: absoluteOutput, captionsFile });
  await run(tools.ffmpeg, command);

  const thumbnailFile = replaceExtension(absoluteOutput, ".thumbnail.jpg");
  await run(tools.ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ss", seconds(manifest.thumbnail.atMs), "-i", absoluteOutput,
    "-frames:v", "1",
    "-vf", `scale=${manifest.thumbnail.width}:${manifest.thumbnail.height}:force_original_aspect_ratio=decrease,pad=${manifest.thumbnail.width}:${manifest.thumbnail.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    thumbnailFile
  ]);

  const validation = await validateOutput({
    mediaFile: absoluteOutput,
    thumbnailFile,
    manifest,
    tools
  });
  const mediaBytes = await readFile(absoluteOutput);
  const mediaSha256 = createHash("sha256").update(mediaBytes).digest("hex");
  const thumbnailBytes = await readFile(thumbnailFile);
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
      file: path.basename(absoluteOutput),
      persistedLocalPath: absoluteOutput,
      mimeType: "video/mp4",
      bytes: mediaBytes.byteLength,
      sha256: mediaSha256,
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
      bytes: thumbnailBytes.byteLength,
      sha256: createHash("sha256").update(thumbnailBytes).digest("hex"),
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
  const metadataFile = replaceExtension(absoluteOutput, ".metadata.json");
  await writeFile(metadataFile, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  return { outputFile: absoluteOutput, thumbnailFile, metadataFile, metadata };
}

function buildRenderCommand({ manifest, assets, outputFile, captionsFile }) {
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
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

export async function validateOutput({ mediaFile, thumbnailFile, manifest, tools: suppliedTools }) {
  const tools = suppliedTools ?? await resolveTools();
  await preflightTools(tools);
  const probe = await probeMedia(tools.ffprobe, mediaFile);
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
  await run(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", mediaFile, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);

  const thumbnailProbe = await probeMedia(tools.ffprobe, thumbnailFile);
  const thumbnailVideo = thumbnailProbe.streams.find((stream) => stream.codec_type === "video");
  assertOutput(thumbnailVideo, "thumbnail has no video/image stream");
  assertOutput(thumbnailVideo.width === manifest.thumbnail.width && thumbnailVideo.height === manifest.thumbnail.height, "thumbnail dimensions do not match manifest");
  assertOutput((await stat(thumbnailFile)).size > 0, "thumbnail is empty");
  const audioAnalysis = await analyzeAudio(tools.ffmpeg, mediaFile);
  assertOutput(Number.isFinite(audioAnalysis.integratedLufs), "integrated loudness could not be measured");
  assertOutput(Number.isFinite(audioAnalysis.truePeakDb), "true peak could not be measured");
  assertOutput(Math.abs(audioAnalysis.integratedLufs - manifest.audio.targetLufs) <= 2, `integrated loudness ${audioAnalysis.integratedLufs} LUFS misses target ${manifest.audio.targetLufs}`);
  assertOutput(audioAnalysis.truePeakDb <= manifest.audio.truePeakDb + 0.5, `true peak ${audioAnalysis.truePeakDb} dB exceeds target ${manifest.audio.truePeakDb}`);
  return { probe: compactProbe(probe), thumbnailProbe: compactProbe(thumbnailProbe), audioAnalysis, durationToleranceMs };
}

async function probeMedia(ffprobe, file) {
  const result = await run(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]);
  return JSON.parse(result.stdout);
}

async function validateSourceMedia({ assets, manifest, tools }) {
  const receipts = [];
  const uniqueAssetIds = new Set([
    ...manifest.scenes.map((scene) => scene.assetId),
    ...manifest.audio.voice.map((clip) => clip.assetId),
    ...manifest.audio.music.map((clip) => clip.assetId)
  ]);
  for (const assetId of uniqueAssetIds) {
    const asset = requiredAsset(assets, assetId);
    const probe = await probeMedia(tools.ffprobe, asset.path);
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
    const bytes = await readFile(asset.path);
    receipts.push({
      assetId,
      kind: asset.kind,
      declaredMimeType: asset.mimeType,
      actualFormat: probe.format.format_name,
      actualCodec: probe.streams.find((stream) => stream.codec_type === streamType).codec_name,
      persisted: true,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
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

async function analyzeAudio(ffmpeg, file) {
  const result = await run(ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-filter:a", "ebur128=peak=true", "-f", "null", "-"]);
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

function requiredAsset(assets, assetId) {
  const asset = assets.get(assetId);
  if (!asset) throw new Error(`assetId ${assetId} was not resolved`);
  return asset;
}

async function validateResolvedAssets(assets, manifest) {
  if (!(assets instanceof Map)) throw new TypeError("resolved assets must be a Map");
  const references = new Set([
    ...manifest.scenes.map((scene) => scene.assetId),
    ...manifest.audio.voice.map((clip) => clip.assetId),
    ...manifest.audio.music.map((clip) => clip.assetId)
  ]);
  for (const assetId of references) {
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

function assertOutput(condition, message) {
  if (!condition) throw new Error(`Rendered output validation failed: ${message}`);
}

function assertSource(condition, message) {
  if (!condition) throw new Error(`Source asset validation failed: ${message}`);
}
