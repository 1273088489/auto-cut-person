import assert from "node:assert/strict";
import test from "node:test";
import { S3ObjectStore } from "../src/object-store.js";

test("S3 signer creates workspace-scoped short-lived SigV4 URLs", () => {
  const store = new S3ObjectStore({
    endpoint: "http://minio:9000",
    publicEndpoint: "https://objects.auto-cut.invalid",
    bucket: "autocut",
    accessKey: "synthetic-access",
    secretKey: "synthetic-secret",
    clock: () => new Date("2026-07-20T00:00:00.000Z")
  });
  const key = store.key({ workspaceId: "ws_1", assetId: "asset_1" });
  assert.equal(key, "private/ws_1/source/asset_1");
  const url = new URL(store.uploadUrl(key, "video/mp4", 300));
  assert.equal(url.origin, "https://objects.auto-cut.invalid");
  assert.equal(url.pathname, "/autocut/private/ws_1/source/asset_1");
  assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "content-type;host");
  assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
});

test("HEAD verification returns object-store facts", async () => {
  let request;
  const store = new S3ObjectStore({
    endpoint: "http://minio:9000", bucket: "autocut", accessKey: "synthetic-access", secretKey: "synthetic-secret",
    clock: () => new Date("2026-07-20T00:00:00.000Z"),
    fetchImpl: async (url, init) => {
      request = { url: String(url), init };
      return new Response(null, { status: 200, headers: { "Content-Length": "4096", "Content-Type": "video/mp4", ETag: '"synthetic-etag"' } });
    }
  });
  assert.deepEqual(await store.head("private/ws_1/source/asset_1"), { byteSize: 4096, contentType: "video/mp4", etag: "synthetic-etag" });
  assert.equal(request.init.method, "HEAD");
  assert.equal(new URL(request.url).origin, "http://minio:9000");
});
