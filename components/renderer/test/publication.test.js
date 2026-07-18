import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { publishArtifacts } from "../src/renderer.js";

test("publication rollback restores old finals after an intermediate rename failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-publish-"));
  const workDir = path.join(root, "work");
  await mkdir(workDir);
  const artifacts = [];
  for (const name of ["media", "thumbnail", "metadata", "receipt"]) {
    const staged = path.join(workDir, `${name}.new`);
    const final = path.join(root, name);
    await writeFile(staged, `new-${name}`);
    await writeFile(final, `old-${name}`);
    artifacts.push({ staged, final });
  }
  let publishedRenames = 0;
  const renameFile = async (source, target) => {
    if (source.endsWith(".new")) {
      publishedRenames += 1;
      if (publishedRenames === 2) throw new Error("synthetic publication failure");
    }
    return rename(source, target);
  };
  try {
    await assert.rejects(publishArtifacts({ workDir, artifacts, renameFile }), /synthetic publication failure/);
    for (const { final } of artifacts) {
      assert.equal(await readFile(final, "utf8"), `old-${path.basename(final)}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publication checks AbortSignal between renames and restores old finals", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-publish-abort-"));
  const workDir = path.join(root, "work");
  await mkdir(workDir);
  const artifacts = [];
  for (const name of ["media", "thumbnail", "metadata", "receipt"]) {
    const staged = path.join(workDir, `${name}.new`);
    const final = path.join(root, name);
    await writeFile(staged, `new-${name}`);
    await writeFile(final, `old-${name}`);
    artifacts.push({ staged, final });
  }
  const controller = new AbortController();
  let publishedRenames = 0;
  const events = [];
  const renameFile = async (source, target) => {
    events.push({ source, target });
    const result = await rename(source, target);
    if (source.endsWith(".new")) {
      publishedRenames += 1;
      if (publishedRenames === 1) controller.abort(new Error("synthetic cancellation"));
    }
    return result;
  };
  try {
    await assert.rejects(publishArtifacts({ workDir, artifacts, signal: controller.signal, renameFile }), { name: "AbortError" });
    for (const { final } of artifacts) {
      assert.equal(await readFile(final, "utf8"), `old-${path.basename(final)}`);
    }
    const restores = events.filter((event) => event.source.includes(`${path.sep}backups${path.sep}`));
    assert.equal(path.basename(restores.at(-1).target), "receipt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rollback failure is visible and preserves recovery backups", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-publish-recovery-"));
  const workDir = path.join(root, "work");
  await mkdir(workDir);
  const artifacts = [];
  for (const name of ["media", "thumbnail"]) {
    const staged = path.join(workDir, `${name}.new`);
    const final = path.join(root, name);
    await writeFile(staged, `new-${name}`);
    await writeFile(final, `old-${name}`);
    artifacts.push({ staged, final });
  }
  let publishedRenames = 0;
  const renameFile = async (source, target) => {
    if (source.includes(`${path.sep}backups${path.sep}`)) throw new Error("synthetic restore failure");
    if (source.endsWith(".new")) {
      publishedRenames += 1;
      if (publishedRenames === 2) throw new Error("synthetic commit failure");
    }
    return rename(source, target);
  };
  try {
    let failure;
    await assert.rejects(publishArtifacts({ workDir, artifacts, renameFile }), (error) => { failure = error; return true; });
    assert.equal(failure.code, "RENDER_PUBLICATION_ROLLBACK_FAILED");
    assert.equal(failure.recoveryDirectory, workDir);
    const backups = await readFile(path.join(workDir, "backups", "0-media"), "utf8");
    assert.equal(backups, "old-media");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("old receipt is withdrawn first and restored last while new receipt commits last", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-publish-order-"));
  const workDir = path.join(root, "work");
  await mkdir(workDir);
  const artifacts = [];
  for (const name of ["media", "thumbnail", "metadata", "receipt"]) {
    const staged = path.join(workDir, `${name}.new`);
    const final = path.join(root, name);
    await writeFile(staged, `new-${name}`);
    await writeFile(final, `old-${name}`);
    artifacts.push({ staged, final });
  }
  const events = [];
  const renameFile = async (source, target) => {
    events.push({ source, target });
    return rename(source, target);
  };
  try {
    await publishArtifacts({ workDir, artifacts, renameFile });
    const backupEvents = events.filter((event) => event.target.includes(`${path.sep}backups${path.sep}`));
    const publishEvents = events.filter((event) => event.source.endsWith(".new"));
    assert.equal(path.basename(backupEvents[0].source), "receipt");
    assert.equal(path.basename(publishEvents.at(-1).target), "receipt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
