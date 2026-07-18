import assert from "node:assert/strict";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { hashFile } from "../src/hash.js";

test("hashFile streams a 256 MiB sparse file with bounded chunks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "renderer-hash-"));
  const file = path.join(root, "large.bin");
  const bytes = 256 * 1024 * 1024;
  const handle = await open(file, "w");
  await handle.truncate(bytes);
  await handle.close();
  let largestChunk = 0;
  try {
    const result = await hashFile(file, { onChunk: (size) => { largestChunk = Math.max(largestChunk, size); } });
    assert.equal(result.bytes, bytes);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.ok(largestChunk <= 64 * 1024, `largest chunk was ${largestChunk} bytes`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
