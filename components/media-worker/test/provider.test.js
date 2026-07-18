import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  AgnesVideoProvider,
  FixtureAgnesTransport,
  assertSafeProviderUrl
} from "../src/index.js";

test("Agnes stores both IDs and polls status/result with video_id", async () => {
  const [submission, queued, completed] = await Promise.all([
    fixture("video.submit.json"),
    fixture("video.poll.queued.json"),
    fixture("video.poll.completed.json")
  ]);
  const transport = new FixtureAgnesTransport({ submission, polls: [queued, completed] });
  const provider = new AgnesVideoProvider({ transport, webhookSecret: "synthetic-test-secret" });
  const reference = await provider.submit({
    kind: "video",
    model: "agnes-video-v2.0",
    prompt: "Synthetic prompt",
    duration_seconds: 5,
    aspect_ratio: "9:16"
  });
  assert.deepEqual(reference, {
    externalJobId: "task-fixture-001",
    taskId: "task-fixture-001",
    videoId: "video-fixture-001"
  });
  assert.deepEqual(await provider.status(reference), { state: "queued" });
  assert.equal((await provider.result(reference)).temporaryUrl, "https://provider.invalid/fixtures/video-001.mp4");
  assert.deepEqual(transport.calls.poll, [
    "/agnesapi?video_id=video-fixture-001",
    "/agnesapi?video_id=video-fixture-001"
  ]);
});

test("Agnes requires an explicitly injected webhook secret", () => {
  assert.throws(
    () => new AgnesVideoProvider({ transport: new FixtureAgnesTransport({}) }),
    /webhookSecret is required/
  );
});

test("webhook signature is checked against the original bytes before JSON parsing", async () => {
  const secret = "synthetic-test-secret";
  const transport = new FixtureAgnesTransport({});
  const provider = new AgnesVideoProvider({ transport, webhookSecret: secret });
  const rawBody = Buffer.from(JSON.stringify({
    event_id: "event-fixture-001",
    task_id: "task-fixture-001",
    video_id: "video-fixture-001",
    status: "completed"
  }));
  const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const event = await provider.verifyWebhook(rawBody, { "X-Agnes-Signature": signature });
  assert.equal(event.eventId, "event-fixture-001");
  assert.equal(event.state, "succeeded");
  await assert.rejects(
    provider.verifyWebhook(Buffer.from(`${rawBody.toString()} `), { "x-agnes-signature": signature }),
    { code: "AUTHENTICATION_FAILED" }
  );
});

test("worker URL guard rejects local and private download targets", () => {
  assert.equal(assertSafeProviderUrl("https://provider.invalid/result.mp4"), "https://provider.invalid/result.mp4");
  for (const url of [
    "http://provider.invalid/result.mp4",
    "https://localhost/result.mp4",
    "https://127.0.0.1/result.mp4",
    "https://10.0.0.1/result.mp4",
    "https://100.64.0.1/result.mp4",
    "https://192.0.2.1/result.mp4",
    "https://198.18.0.1/result.mp4",
    "https://203.0.113.1/result.mp4",
    "https://[::1]/result.mp4",
    "https://[::ffff:127.0.0.1]/result.mp4",
    "https://[ff02::1]/result.mp4"
  ]) {
    assert.throws(() => assertSafeProviderUrl(url), { code: "OUTPUT_VALIDATION_FAILED" });
  }
});

async function fixture(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/agnes/${name}`, import.meta.url), "utf8"));
}
