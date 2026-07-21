import assert from "node:assert/strict";
import test from "node:test";
import { S3PrivateObjectStore } from "../src/transports.js";
import { S3CompatibleHttpClient } from "../src/s3-http-client.js";

const endpoint = process.env.TEST_S3_ENDPOINT;
const bucket = process.env.TEST_S3_BUCKET;
const accessKey = process.env.TEST_S3_ACCESS_KEY;
const secretKey = process.env.TEST_S3_SECRET_KEY;
if (!endpoint || !bucket || !accessKey || !secretKey) {
  throw new Error("TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY, and TEST_S3_SECRET_KEY are required");
}

test("S3-compatible private object write returns a deterministic private receipt", async () => {
  const client = new S3CompatibleHttpClient({ endpoint, accessKey, secretKey, allowInsecureHttp: true });
  const store = new S3PrivateObjectStore({ client, bucket });
  const receipt = await store.putPrivate({
    workspaceId: "nxt017-s3-workspace",
    idempotencyKey: "provider-result:nxt017-s3-job",
    jobId: "nxt017-s3-job",
    body: Buffer.from("synthetic-private-s3-output"),
    contentType: "video/mp4",
    metadata: { validation: "ffprobe+decode", probe: { width: 360, height: 640 } }
  });
  assert.equal(receipt.access, "private");
  assert.match(receipt.object_key, /^workspaces\/nxt017-s3-workspace\/provider-results\/[a-f0-9]{64}$/);
  assert.equal(receipt.mime_type, "video/mp4");
  assert.equal(receipt.byte_size, 27);
  const anonymous = await fetch(`${endpoint}/${bucket}/${receipt.object_key}`, { redirect: "error" });
  assert.equal(anonymous.status, 403);
});
