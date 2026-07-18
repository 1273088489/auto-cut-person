import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("renderer image contract is non-root, health-checked, and read-only-root compatible", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.equal((dockerfile.match(/^FROM node:22\.17\.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0/gm) ?? []).length, 2);
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.match(dockerfile, /^VOLUME \["\/work"\]$/m);
  assert.match(dockerfile, /^HEALTHCHECK .*\\$/m);
  assert.match(dockerfile, /--interval=5m --timeout=10s --start-period=30s/);
  assert.match(dockerfile, /CMD \["node", "\/opt\/renderer\/scripts\/container-healthcheck\.js"\]/);
  assert.match(dockerfile, /^ENTRYPOINT \["node", "\/opt\/renderer\/src\/cli\.js"\]$/m);
  assert.doesNotMatch(dockerfile, /USER\s+(?:0|root)\s*$/m);
});

test("committed SPDX and license evidence match the pinned FFmpeg policy", async () => {
  const policy = JSON.parse(await readFile(new URL("../toolchain/linux-x64.json", import.meta.url), "utf8"));
  const sbom = JSON.parse(await readFile(new URL("../supply-chain/renderer.spdx.json", import.meta.url), "utf8"));
  const ffmpeg = sbom.packages.find((item) => item.SPDXID === "SPDXRef-Package-FFmpeg");
  const node = sbom.packages.find((item) => item.SPDXID === "SPDXRef-Package-Node");
  assert.equal(ffmpeg.versionInfo, policy.release);
  assert.equal(ffmpeg.downloadLocation, policy.source.url);
  assert.equal(ffmpeg.licenseDeclared, policy.license);
  assert.equal(ffmpeg.checksums[0].checksumValue, policy.archive.sha256);
  assert.equal(node.licenseDeclared, "NOASSERTION");
  assert.equal(node.checksums[0].checksumValue, "b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0");
  assert.ok(sbom.packages.every((item) => item.copyrightText === "NOASSERTION"));
  const notice = await readFile(new URL("../supply-chain/THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  assert.match(notice, new RegExp(policy.files.license.sha256));
  assert.match(notice, new RegExp(String(policy.files.license.bytes)));
});
