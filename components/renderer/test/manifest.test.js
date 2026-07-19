import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readJson, resolveAssetCatalog, validateManifest } from "../src/manifest.js";
import { render } from "../src/renderer.js";

const fixtureFile = new URL("../fixtures/v1/manifests/vertical.json", import.meta.url);

test("all v1 aspect-ratio manifests pass deterministic validation", async () => {
  for (const name of ["vertical", "square", "landscape"]) {
    const manifest = await readJson(new URL(`../fixtures/v1/manifests/${name}.json`, import.meta.url));
    assert.equal(validateManifest(manifest), manifest);
  }
});

test("manifest rejects provider fields and ambiguous timing", async () => {
  const source = await readJson(fixtureFile);
  assert.throws(() => validateManifest({ ...structuredClone(source), providerUrl: "https://provider.invalid/file.mp4" }), /unsupported fields: providerUrl/);
  const secret = structuredClone(source);
  secret.output.apiKey = "synthetic-but-forbidden";
  assert.throws(() => validateManifest(secret), /unsupported fields: apiKey/);
  const overlap = structuredClone(source);
  overlap.scenes[1].startMs = 1900;
  assert.throws(() => validateManifest(overlap), /overlap does not match transition duration/);
  const captions = structuredClone(source);
  captions.captions[1].startMs = 1500;
  assert.throws(() => validateManifest(captions), /overlaps the previous caption/);
});

test("renderer does not attach a receipt before a usable v1 manifest identity exists", async () => {
  const source = await readJson(fixtureFile);
  for (const [field, value] of [["renderId", ""], ["renderId", "INVALID"], ["schemaVersion", "2.0"]]) {
    const manifest = structuredClone(source);
    manifest[field] = value;
    let failure;
    await assert.rejects(render({ manifest, assets: new Map(), outputFile: "identity-invalid.mp4" }), (error) => {
      failure = error;
      return true;
    });
    assert.equal(failure.receipt, undefined, `${field}=${value} must not create an attempt receipt`);
  }

  const invalidBody = structuredClone(source);
  invalidBody.output.width = 481;
  let validationFailure;
  await assert.rejects(render({ manifest: invalidBody, assets: new Map(), outputFile: "identity-valid.mp4" }), (error) => {
    validationFailure = error;
    return true;
  });
  assert.equal(validationFailure.receipt.error.stage, "manifest_validation");
});

test("asset catalog accepts only persisted files inside its controlled local root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-assets-"));
  const assetsDir = path.join(root, "assets");
  await mkdir(assetsDir);
  for (const file of ["image.ppm", "video.mp4", "voice.wav", "music.wav"]) await writeFile(path.join(assetsDir, file), "fixture");
  const base = {
    version: "1.0",
    assetRoot: "assets",
    assets: [
      { assetId: "fixture-image", kind: "image", persisted: true, file: "image.ppm", mimeType: "image/x-portable-pixmap" },
      { assetId: "fixture-video", kind: "video", persisted: true, file: "video.mp4", mimeType: "video/mp4" },
      { assetId: "fixture-voice", kind: "audio", persisted: true, file: "voice.wav", mimeType: "audio/wav" },
      { assetId: "fixture-music", kind: "audio", persisted: true, file: "music.wav", mimeType: "audio/wav" }
    ]
  };
  const catalogFile = path.join(root, "catalog.json");
  await writeFile(catalogFile, JSON.stringify(base));
  const manifest = validateManifest(await readJson(fixtureFile));
  const resolved = await resolveAssetCatalog(catalogFile, manifest);
  assert.equal(resolved.get("fixture-image").persisted, true);

  base.assets[0].persisted = false;
  await writeFile(catalogFile, JSON.stringify(base));
  await assert.rejects(resolveAssetCatalog(catalogFile, manifest), /must be persisted/);
  base.assets[0].persisted = true;
  base.assets[0].file = "https://provider.invalid/image.jpg";
  await writeFile(catalogFile, JSON.stringify(base));
  await assert.rejects(resolveAssetCatalog(catalogFile, manifest), /must not be a URL/);

  base.assets[0].file = "image.ppm";
  base.assets[0].mimeType = "video/mp4";
  await writeFile(catalogFile, JSON.stringify(base));
  await assert.rejects(resolveAssetCatalog(catalogFile, manifest), /mimeType does not match kind image/);
});

test("renderer refuses a non-MP4 output contract before invoking media tools", async () => {
  const manifest = validateManifest(await readJson(fixtureFile));
  let outputFailure;
  await assert.rejects(
    render({ manifest, assets: new Map(), outputFile: "fixture.mkv" }),
    (error) => { outputFailure = error; return /must use the .mp4 extension/.test(error.message); }
  );
  assert.equal(outputFailure.receipt.error.stage, "output_contract");
  assert.equal(outputFailure.receipt.publication.committed, false);
  let assetFailure;
  await assert.rejects(
    render({
      manifest,
      assets: new Map([["fixture-image", { assetId: "fixture-image", kind: "image", persisted: false, path: "/tmp/image.ppm", assetRoot: "/tmp" }]]),
      outputFile: "fixture.mp4"
    }),
    (error) => { assetFailure = error; return /is not persisted/.test(error.message); }
  );
  assert.equal(assetFailure.receipt.error.stage, "asset_validation");
  assert.equal(assetFailure.receipt.publication.committed, false);
});
