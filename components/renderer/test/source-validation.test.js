import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { generateFixtures } from "../scripts/fixture-support.js";
import { readJson, resolveAssetCatalog, validateManifest } from "../src/manifest.js";
import { render } from "../src/renderer.js";

test("source probe rejects declared MIME that does not match actual bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-source-probe-"));
  const generated = await generateFixtures({ root: path.join(root, "assets") });
  const catalog = JSON.parse(await readFile(generated.catalogFile, "utf8"));
  catalog.assets.find((asset) => asset.assetId === "fixture-image").mimeType = "image/png";
  await writeFile(generated.catalogFile, JSON.stringify(catalog));
  const manifest = validateManifest(await readJson(new URL("../fixtures/v1/manifests/vertical.json", import.meta.url)));
  const assets = await resolveAssetCatalog(generated.catalogFile, manifest);
  await assert.rejects(
    render({ manifest, assets, outputFile: path.join(root, "output.mp4"), tools: generated.tools }),
    /declared MIME image\/png does not match actual media/
  );
});
