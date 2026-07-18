import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const RATIOS = new Map([
  ["9:16", 9 / 16],
  ["1:1", 1],
  ["16:9", 16 / 9]
]);

export async function readJson(file, options = {}) {
  throwIfAborted(options.signal);
  let contents;
  try {
    contents = await readFile(file, { encoding: "utf8", signal: options.signal });
  } catch (error) {
    if (options.signal?.aborted && options.signal.reason instanceof Error) throw options.signal.reason;
    throw error;
  }
  const value = JSON.parse(contents);
  throwIfAborted(options.signal);
  return value;
}

export function validateManifest(manifest) {
  assertObject(manifest, "manifest");
  assertKeys(manifest, ["schemaVersion", "renderId", "template", "output", "scenes", "captions", "audio", "thumbnail"], "manifest");
  assert(manifest.schemaVersion === "1.0", "schemaVersion must be 1.0");
  assert(/^[a-z0-9][a-z0-9_-]{2,63}$/.test(manifest.renderId), "renderId is invalid");
  assertObject(manifest.template, "template");
  assertKeys(manifest.template, ["templateId", "revision"], "template");
  assertString(manifest.template.templateId, "template.templateId");
  assertInteger(manifest.template.revision, "template.revision", 1);
  validateOutput(manifest.output);
  validateScenes(manifest.scenes, manifest.output.durationMs);
  validateCaptions(manifest.captions, manifest.output.durationMs);
  validateAudio(manifest.audio, manifest.output.durationMs);
  validateThumbnail(manifest.thumbnail, manifest.output.durationMs);
  return manifest;
}

function validateOutput(output) {
  assertObject(output, "output");
  assertKeys(output, ["aspectRatio", "width", "height", "fps", "durationMs", "videoCodec", "pixelFormat", "audioCodec", "audioSampleRate", "audioChannels"], "output");
  assert(RATIOS.has(output.aspectRatio), "output.aspectRatio must be 9:16, 1:1, or 16:9");
  assertEvenInteger(output.width, "output.width");
  assertEvenInteger(output.height, "output.height");
  const actualRatio = output.width / output.height;
  assert(Math.abs(actualRatio - RATIOS.get(output.aspectRatio)) < 0.002, "output dimensions do not match aspectRatio");
  assert(output.fps === 30, "output.fps must be 30");
  assertInteger(output.durationMs, "output.durationMs", 1);
  assert(output.videoCodec === "h264", "output.videoCodec must be h264");
  assert(output.pixelFormat === "yuv420p", "output.pixelFormat must be yuv420p");
  assert(output.audioCodec === "aac", "output.audioCodec must be aac");
  assert(output.audioSampleRate === 48000, "output.audioSampleRate must be 48000");
  assert(output.audioChannels === 2, "output.audioChannels must be 2");
}

function validateScenes(scenes, durationMs) {
  assert(Array.isArray(scenes) && scenes.length > 0, "scenes must not be empty");
  let previous = null;
  for (const [index, scene] of scenes.entries()) {
    assertObject(scene, `scenes[${index}]`);
    assertKeys(scene, ["sceneId", "assetId", "startMs", "endMs", "trimStartMs", "fit", "focalPoint", "safeArea", "transition"], `scenes[${index}]`);
    assertString(scene.sceneId, `scenes[${index}].sceneId`);
    assertAssetId(scene.assetId, `scenes[${index}].assetId`);
    validateRange(scene, `scenes[${index}]`, durationMs);
    assertInteger(scene.trimStartMs, `scenes[${index}].trimStartMs`, 0);
    assert(["cover", "contain"].includes(scene.fit), `scenes[${index}].fit must be cover or contain`);
    validatePoint(scene.focalPoint, `scenes[${index}].focalPoint`);
    validateSafeArea(scene.safeArea, `scenes[${index}].safeArea`);
    assertObject(scene.transition, `scenes[${index}].transition`);
    assertKeys(scene.transition, ["type", "durationMs"], `scenes[${index}].transition`);
    assert(["cut", "crossfade"].includes(scene.transition.type), `scenes[${index}].transition.type is invalid`);
    assertInteger(scene.transition.durationMs, `scenes[${index}].transition.durationMs`, 0);
    assert(scene.transition.durationMs <= 1000, `scenes[${index}].transition.durationMs exceeds 1000`);
    if (index === 0) {
      assert(scene.startMs === 0, "the first scene must start at 0");
      assert(scene.transition.type === "cut" && scene.transition.durationMs === 0, "the first scene transition must be a zero-duration cut");
    } else {
      const overlap = previous.endMs - scene.startMs;
      const expected = scene.transition.type === "crossfade" ? scene.transition.durationMs : 0;
      assert(overlap === expected, `scenes[${index}] absolute overlap does not match transition duration`);
      assert(scene.endMs > previous.endMs, `scenes[${index}] must extend the timeline`);
    }
    previous = scene;
  }
  assert(previous.endMs === durationMs, "last scene endMs must equal output.durationMs");
}

function validateCaptions(captions, durationMs) {
  assert(Array.isArray(captions), "captions must be an array");
  let previousEnd = 0;
  for (const [index, caption] of captions.entries()) {
    assertKeys(caption, ["startMs", "endMs", "text"], `captions[${index}]`);
    validateRange(caption, `captions[${index}]`, durationMs);
    assert(caption.startMs >= previousEnd, `captions[${index}] overlaps the previous caption`);
    assertString(caption.text, `captions[${index}].text`);
    assert(!caption.text.includes("\u0000"), `captions[${index}].text contains NUL`);
    previousEnd = caption.endMs;
  }
}

function validateAudio(audio, durationMs) {
  assertObject(audio, "audio");
  assertKeys(audio, ["targetLufs", "truePeakDb", "voice", "music"], "audio");
  assertNumber(audio.targetLufs, "audio.targetLufs", -24, -12);
  assertNumber(audio.truePeakDb, "audio.truePeakDb", -3, -1);
  for (const lane of ["voice", "music"]) {
    assert(Array.isArray(audio[lane]), `audio.${lane} must be an array`);
    for (const [index, clip] of audio[lane].entries()) {
      assertKeys(clip, ["assetId", "startMs", "endMs", "trimStartMs", "gainDb"], `audio.${lane}[${index}]`);
      validateRange(clip, `audio.${lane}[${index}]`, durationMs);
      assertAssetId(clip.assetId, `audio.${lane}[${index}].assetId`);
      assertInteger(clip.trimStartMs, `audio.${lane}[${index}].trimStartMs`, 0);
      assertNumber(clip.gainDb, `audio.${lane}[${index}].gainDb`, -60, 12);
    }
  }
}

function validateThumbnail(thumbnail, durationMs) {
  assertObject(thumbnail, "thumbnail");
  assertKeys(thumbnail, ["atMs", "width", "height", "format"], "thumbnail");
  assertInteger(thumbnail.atMs, "thumbnail.atMs", 0);
  assert(thumbnail.atMs < durationMs, "thumbnail.atMs must be inside the output timeline");
  assertInteger(thumbnail.width, "thumbnail.width", 2);
  assertInteger(thumbnail.height, "thumbnail.height", 2);
  assert(thumbnail.format === "jpeg", "thumbnail.format must be jpeg");
}

export async function resolveAssetCatalog(catalogFile, manifest, options = {}) {
  const signal = options.signal;
  throwIfAborted(signal);
  const catalog = await readJson(catalogFile, { signal });
  assertObject(catalog, "asset catalog");
  assertKeys(catalog, ["version", "assetRoot", "assets"], "asset catalog");
  assert(catalog.version === "1.0", "asset catalog version must be 1.0");
  assertString(catalog.assetRoot, "asset catalog assetRoot");
  assert(Array.isArray(catalog.assets), "asset catalog assets must be an array");
  const catalogDir = path.dirname(path.resolve(catalogFile));
  const rootCandidate = path.resolve(catalogDir, catalog.assetRoot);
  const root = await realpath(rootCandidate);
  throwIfAborted(signal);
  const assets = new Map();
  for (const [index, asset] of catalog.assets.entries()) {
    throwIfAborted(signal);
    assertObject(asset, `assets[${index}]`);
    assertKeys(asset, ["assetId", "kind", "persisted", "file", "mimeType"], `assets[${index}]`);
    assertAssetId(asset.assetId, `assets[${index}].assetId`);
    assert(["image", "video", "audio"].includes(asset.kind), `assets[${index}].kind is invalid`);
    assert(asset.persisted === true, `assets[${index}] must be persisted`);
    assertString(asset.file, `assets[${index}].file`);
    assertString(asset.mimeType, `assets[${index}].mimeType`);
    assert(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(asset.mimeType), `assets[${index}].mimeType is invalid`);
    assert(asset.mimeType.startsWith(`${asset.kind}/`), `assets[${index}].mimeType does not match kind ${asset.kind}`);
    assert(!looksLikeUrl(asset.file), `assets[${index}].file must not be a URL`);
    assert(!path.isAbsolute(asset.file), `assets[${index}].file must be relative to assetRoot`);
    const resolved = await realpath(path.resolve(root, asset.file));
    throwIfAborted(signal);
    assert(isWithin(root, resolved), `assets[${index}].file escapes assetRoot`);
    assert((await stat(resolved)).isFile(), `assets[${index}].file must be a regular file`);
    throwIfAborted(signal);
    assert(!assets.has(asset.assetId), `duplicate assetId ${asset.assetId}`);
    assets.set(asset.assetId, { ...asset, path: resolved, assetRoot: root });
  }
  for (const reference of collectAssetReferences(manifest)) {
    const asset = assets.get(reference.assetId);
    assert(asset, `assetId ${reference.assetId} is missing from the persisted catalog`);
    assert(reference.kinds.includes(asset.kind), `assetId ${reference.assetId} has kind ${asset.kind}, expected ${reference.kinds.join(" or ")}`);
  }
  return assets;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Renderer manifest operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  throw error;
}

function collectAssetReferences(manifest) {
  return [
    ...manifest.scenes.map((scene) => ({ assetId: scene.assetId, kinds: ["image", "video"] })),
    ...manifest.audio.voice.map((clip) => ({ assetId: clip.assetId, kinds: ["audio"] })),
    ...manifest.audio.music.map((clip) => ({ assetId: clip.assetId, kinds: ["audio"] }))
  ];
}

function validateRange(value, label, maxEnd) {
  assertObject(value, label);
  assertInteger(value.startMs, `${label}.startMs`, 0);
  assertInteger(value.endMs, `${label}.endMs`, 1);
  assert(value.startMs < value.endMs, `${label} must have startMs < endMs`);
  assert(value.endMs <= maxEnd, `${label}.endMs exceeds output duration`);
}

function validatePoint(value, label) {
  assertObject(value, label);
  assertKeys(value, ["x", "y"], label);
  assertNumber(value.x, `${label}.x`, 0, 1);
  assertNumber(value.y, `${label}.y`, 0, 1);
}

function validateSafeArea(value, label) {
  assertObject(value, label);
  assertKeys(value, ["top", "right", "bottom", "left"], label);
  for (const edge of ["top", "right", "bottom", "left"]) {
    assertNumber(value[edge], `${label}.${edge}`, 0, 0.5);
  }
  assert(value.top + value.bottom < 1, `${label} vertical edges leave no content area`);
  assert(value.left + value.right < 1, `${label} horizontal edges leave no content area`);
}

function looksLikeUrl(value) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function assertAssetId(value, label) {
  assert(typeof value === "string" && /^[a-z0-9][a-z0-9_-]{2,127}$/.test(value), `${label} is invalid`);
}

function assertString(value, label) {
  assert(typeof value === "string" && value.length > 0, `${label} must be a non-empty string`);
}

function assertObject(value, label) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
}

function assertKeys(value, allowed, label) {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  assert(unexpected.length === 0, `${label} contains unsupported fields: ${unexpected.join(", ")}`);
}

function assertInteger(value, label, minimum) {
  assert(Number.isInteger(value) && value >= minimum, `${label} must be an integer >= ${minimum}`);
}

function assertEvenInteger(value, label) {
  assertInteger(value, label, 2);
  assert(value % 2 === 0, `${label} must be even`);
}

function assertNumber(value, label, minimum, maximum) {
  assert(typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum, `${label} must be between ${minimum} and ${maximum}`);
}

function assert(condition, message) {
  if (!condition) throw new TypeError(`Invalid render manifest: ${message}`);
}
