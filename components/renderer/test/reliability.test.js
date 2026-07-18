import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { generateFixtures } from "../scripts/fixture-support.js";
import { hashFile } from "../src/hash.js";
import { readJson, resolveAssetCatalog, validateManifest } from "../src/manifest.js";
import { RendererWorker, renderFromFiles } from "../src/renderer.js";
import { run } from "../src/tools.js";

const manifestFile = new URL("../fixtures/v1/manifests/vertical.json", import.meta.url);

test("success receipt is committed last and matches published artifact evidence", async () => {
  const job = await createJob("success");
  try {
    const result = await new RendererWorker().render(job.options);
    const receipt = JSON.parse(await readFile(result.receiptFile, "utf8"));
    assert.equal(receipt.schemaVersion, "1.0");
    assert.equal(receipt.render.renderId, job.options.manifest.renderId);
    assert.equal(receipt.attempt.outcome, "succeeded");
    assert.equal(receipt.publication.committed, true);
    assert.equal(receipt.toolchain.policyId, result.metadata.toolchain.policyId);
    for (const artifact of receipt.outputs) {
      const file = artifact.role === "media" ? result.outputFile : artifact.role === "thumbnail" ? result.thumbnailFile : result.metadataFile;
      const actual = await hashFile(file);
      assert.equal(artifact.bytes, actual.bytes);
      assert.equal(artifact.sha256, actual.sha256);
    }
    assert.ok(receipt.sources.every((source) => source.fullDecodePassed === true));
  } finally {
    await rm(job.root, { recursive: true, force: true });
  }
});

test("probe-readable truncated MP4 fails source full decode and preserves old finals", async () => {
  const job = await createJob("corrupt");
  const oldFiles = finalFiles(job.options.outputFile);
  try {
    for (const file of oldFiles) await writeFile(file, `old-${path.basename(file)}`);
    const corruptFile = path.join(job.assetsRoot, "corrupt.mp4");
    const sourceFile = path.join(job.assetsRoot, "video.mp4");
    const faststartFile = path.join(job.assetsRoot, "faststart.mp4");
    await run(job.tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", sourceFile, "-c", "copy", "-movflags", "+faststart", faststartFile]);
    await copyFile(faststartFile, corruptFile);
    const originalBytes = (await stat(corruptFile)).size;
    await truncate(corruptFile, Math.floor(originalBytes * 0.7));
    await run(job.tools.ffprobe, ["-v", "error", "-show_streams", "-of", "json", corruptFile]);
    await assert.rejects(
      run(job.tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-xerror", "-i", corruptFile, "-map", "0:v:0", "-f", "null", "-"]),
      /exited with code/
    );
    const catalog = JSON.parse(await readFile(job.catalogFile, "utf8"));
    catalog.assets.find((asset) => asset.assetId === "fixture-video").file = "corrupt.mp4";
    await writeFile(job.catalogFile, JSON.stringify(catalog));
    const assets = await resolveAssetCatalog(job.catalogFile, job.options.manifest);
    let failure;
    await assert.rejects(
      new RendererWorker().render({ ...job.options, assets }),
      (error) => { failure = error; return /exited with code/.test(error.message); }
    );
    assert.equal(failure.receipt.error.code, "RENDER_SOURCE_INVALID");
    assert.equal(failure.receipt.error.stage, "source_validation");
    assert.equal(failure.receipt.publication.committed, false);
    assert.equal(JSON.stringify(failure.receipt).includes(job.root), false);
    for (const file of oldFiles) assert.equal(await readFile(file, "utf8"), `old-${path.basename(file)}`);
  } finally {
    await rm(job.root, { recursive: true, force: true });
  }
});

test("cancel, timeout, and runtime quota failures leave no published partials or work directory", async () => {
  for (const mode of ["cancel", "timeout", "quota"]) {
    const job = await createJob(mode);
    try {
      const controller = new AbortController();
      if (mode === "cancel") controller.abort();
      const worker = new RendererWorker({ diskQuotaBytes: mode === "quota" ? 32 * 1024 : 4 * 1024 * 1024 * 1024 });
      let failure;
      await assert.rejects(worker.render({
        ...job.options,
        signal: mode === "cancel" ? controller.signal : undefined,
        timeoutMs: mode === "timeout" ? 1 : undefined,
        reservationBytes: mode === "quota" ? 32 * 1024 : undefined
      }), (error) => { failure = error; return true; });
      const expected = mode === "cancel" ? "RENDER_CANCELLED" : mode === "timeout" ? "RENDER_TIMEOUT" : "RENDER_DISK_QUOTA_EXCEEDED";
      assert.equal(failure.receipt.error.code, expected);
      for (const file of finalFiles(job.options.outputFile)) await assert.rejects(stat(file), { code: "ENOENT" });
      await assert.rejects(stat(path.join(path.dirname(job.options.outputFile), ".renderer-work")), { code: "ENOENT" });
    } finally {
      await rm(job.root, { recursive: true, force: true });
    }
  }
});

test("active render cancellation removes a non-empty staged output and publishes nothing", async () => {
  const job = await createJob("active-cancel");
  const controller = new AbortController();
  try {
    const promise = new RendererWorker().render({ ...job.options, signal: controller.signal });
    await waitForStagedOutput(path.join(path.dirname(job.options.outputFile), ".renderer-work"), promise);
    controller.abort(new Error("caller cancelled active render"));
    let failure;
    await assert.rejects(promise, (error) => { failure = error; return true; });
    assert.equal(failure.receipt.error.code, "RENDER_CANCELLED");
    assert.equal(failure.receipt.publication.committed, false);
    for (const file of finalFiles(job.options.outputFile)) await assert.rejects(stat(file), { code: "ENOENT" });
    await assert.rejects(stat(path.join(path.dirname(job.options.outputFile), ".renderer-work")), { code: "ENOENT" });
  } finally {
    await rm(job.root, { recursive: true, force: true });
  }
});

test("same-output concurrent attempts are serialized and use unique staging attempts", async () => {
  const job = await createJob("same-output");
  try {
    const worker = new RendererWorker({ maxConcurrency: 2 });
    const [first, second] = await Promise.all([
      worker.render(job.options),
      worker.render(job.options)
    ]);
    assert.notEqual(first.receipt.attempt.attemptId, second.receipt.attempt.attemptId);
    const committed = JSON.parse(await readFile(second.receiptFile, "utf8"));
    assert.equal(committed.attempt.attemptId, second.receipt.attempt.attemptId);
    await assert.rejects(stat(path.join(path.dirname(job.options.outputFile), ".renderer-work")), { code: "ENOENT" });
  } finally {
    await rm(job.root, { recursive: true, force: true });
  }
});

test("renderFromFiles rejects pre-abort and entry deadline before media tools or publication", async () => {
  const job = await createJob("entry-deadline");
  try {
    const preAborted = new AbortController();
    preAborted.abort(new Error("caller cancelled before entry"));
    await assert.rejects(renderFromFiles({
      manifestFile,
      assetCatalogFile: job.catalogFile,
      outputFile: job.options.outputFile,
      signal: preAborted.signal,
      tools: { ffmpeg: "/invalid/ffmpeg", ffprobe: "/invalid/ffprobe" }
    }), { name: "AbortError" });

    const catalog = JSON.parse(await readFile(job.catalogFile, "utf8"));
    for (let index = 0; index < 1000; index += 1) {
      catalog.assets.push({
        assetId: `extra-image-${index}`,
        kind: "image",
        persisted: true,
        file: "image.ppm",
        mimeType: "image/x-portable-pixmap"
      });
    }
    await writeFile(job.catalogFile, JSON.stringify(catalog));
    let deadlineFailure;
    await assert.rejects(renderFromFiles({
      manifestFile,
      assetCatalogFile: job.catalogFile,
      outputFile: job.options.outputFile,
      timeoutMs: 1,
      tools: { ffmpeg: "/invalid/ffmpeg", ffprobe: "/invalid/ffprobe" }
    }), (error) => { deadlineFailure = error; return error.name === "TimeoutError" && error.code === "RENDER_TIMEOUT"; });
    if (deadlineFailure.receipt) {
      assert.equal(deadlineFailure.receipt.error.code, "RENDER_TIMEOUT");
      assert.equal(deadlineFailure.receipt.error.stage, "asset_catalog");
    }
    for (const file of finalFiles(job.options.outputFile)) await assert.rejects(stat(file), { code: "ENOENT" });
  } finally {
    await rm(job.root, { recursive: true, force: true });
  }
});

async function createJob(name) {
  const root = await mkdtemp(path.join(tmpdir(), `renderer-${name}-`));
  const assetsRoot = path.join(root, "assets");
  const generated = await generateFixtures({ root: assetsRoot });
  const manifest = validateManifest(await readJson(manifestFile));
  const assets = await resolveAssetCatalog(generated.catalogFile, manifest);
  await mkdir(path.join(root, "output"));
  return {
    root,
    assetsRoot,
    catalogFile: generated.catalogFile,
    tools: generated.tools,
    options: {
      manifest,
      assets,
      outputFile: path.join(root, "output", "video.mp4"),
      tools: generated.tools
    }
  };
}

function finalFiles(outputFile) {
  const base = outputFile.slice(0, -path.extname(outputFile).length);
  return [outputFile, `${base}.thumbnail.jpg`, `${base}.metadata.json`, `${base}.receipt.json`];
}

async function waitForStagedOutput(workRoot, renderPromise, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let cancelled = false;
  const observation = (async () => {
    while (!cancelled && Date.now() < deadline) {
      try {
        for (const entry of await readdir(workRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const staged = path.join(workRoot, entry.name, "output.mp4");
          try {
            if ((await stat(staged)).size > 0) return;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (cancelled) return;
    throw new Error(`Timed out after ${timeoutMs}ms waiting for a non-empty staged output`);
  })();
  try {
    await Promise.race([
      observation,
      renderPromise.then(
        () => { throw new Error("Render completed before a staged output could be observed"); },
        (error) => { throw new Error(`Render failed before staged output observation: ${error.receipt?.error?.code ?? error.name}`); }
      )
    ]);
  } finally {
    cancelled = true;
  }
}
