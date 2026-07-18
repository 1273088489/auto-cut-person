import { mkdir } from "node:fs/promises";
import path from "node:path";
import { renderFromFiles } from "../src/renderer.js";
import { componentRoot, generateFixtures } from "./fixture-support.js";

const root = componentRoot();
const generated = await generateFixtures();
const outputDir = path.join(root, ".tmp", "output");
await mkdir(outputDir, { recursive: true });
const results = [];
for (const name of ["vertical", "square", "landscape"]) {
  const result = await renderFromFiles({
    manifestFile: path.join(root, "fixtures", "v1", "manifests", `${name}.json`),
    assetCatalogFile: generated.catalogFile,
    outputFile: path.join(outputDir, `${name}.mp4`),
    tools: generated.tools
  });
  if (result.metadata.toolchain.source !== "pinned" || result.metadata.toolchain.hashesMatched !== true) {
    throw new Error(`${name} output metadata does not record a hash-verified pinned toolchain`);
  }
  if (result.receipt.publication.committed !== true || result.receipt.validation.fullDecodePassed !== true) {
    throw new Error(`${name} output receipt is not a committed fully decoded render`);
  }
  const repeat = await renderFromFiles({
    manifestFile: path.join(root, "fixtures", "v1", "manifests", `${name}.json`),
    assetCatalogFile: generated.catalogFile,
    outputFile: path.join(outputDir, `${name}.mp4`),
    tools: generated.tools
  });
  if (repeat.metadata.output.sha256 !== result.metadata.output.sha256 || repeat.metadata.thumbnail.sha256 !== result.metadata.thumbnail.sha256) {
    throw new Error(`${name} output hashes are not deterministic across repeated renders`);
  }
  results.push({
    name,
    outputFile: result.outputFile,
    thumbnailFile: result.thumbnailFile,
    metadataFile: repeat.metadataFile,
    receiptFile: repeat.receiptFile,
    sha256: repeat.metadata.output.sha256,
    probe: result.metadata.output.probe,
    audioAnalysis: result.metadata.output.audioAnalysis
  });
}
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
