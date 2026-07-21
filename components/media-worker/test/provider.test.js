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
    request_id: "request-fixture-001",
    idempotency_key: "idempotency-fixture-001",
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
  assert.equal(transport.calls.submit[0].request_id, "request-fixture-001");
  assert.equal(transport.calls.submit[0].idempotency_key, "idempotency-fixture-001");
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

test("provider failure messages redact the audit canary before normalization", async () => {
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const transport = new FixtureAgnesTransport({
    polls: [{
      status: "failed",
      error: {
        code: "provider_timeout",
        message: "token=" + canary,
        headers: { Authorization: "Bearer " + canary },
        raw: { password: canary }
      }
    }]
  });
  const provider = new AgnesVideoProvider({ transport, webhookSecret: ["synthetic-test-", "secret"].join("") });
  const result = await provider.status({ videoId: "video-fixture-001" });
  assert.deepEqual(Object.keys(result.error).sort(), ["message", "retryable"]);
  assert.equal(result.error.retryable, true);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(canary));
});

test("provider error accessors and hostile objects fail closed", async () => {
  let getterCalled = false;
  const hostile = new Proxy({}, { getPrototypeOf() { throw new Error("prototype trap"); } });
  const provider = new AgnesVideoProvider({
    transport: { async poll() { return { status: "failed", error: hostile }; } },
    webhookSecret: ["synthetic-test-", "secret"].join("")
  });
  const accessor = {};
  Object.defineProperty(accessor, "message", { get() { getterCalled = true; return "unsafe"; } });
  const accessorProvider = new AgnesVideoProvider({
    transport: { async poll() { return { status: "failed", error: accessor }; } },
    webhookSecret: ["synthetic-test-", "secret"].join("")
  });
  assert.deepEqual((await provider.status({ videoId: "video-fixture-001" })).error, {
    message: "Provider video generation failed",
    retryable: false
  });
  assert.deepEqual((await accessorProvider.status({ videoId: "video-fixture-001" })).error, {
    message: "Provider video generation failed",
    retryable: false
  });
  assert.equal(getterCalled, false);
});

test("outer responses and status conversion hooks fail closed", async () => {
  let getterCalled = false;
  let toStringCalled = false;
  const responses = [
    new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("descriptor trap"); } }),
    Object.defineProperty({}, "status", { get() { getterCalled = true; return "failed"; } }),
    { status: { toString() { toStringCalled = true; return "failed"; } } }
  ];
  for (const response of responses) {
    const provider = new AgnesVideoProvider({
      transport: { async poll() { return response; } },
      webhookSecret: ["synthetic-test-", "secret"].join("")
    });
    await assert.rejects(provider.status({ videoId: "video-fixture-001" }), { code: "OUTPUT_VALIDATION_FAILED" });
  }
  assert.equal(getterCalled, false);
  assert.equal(toStringCalled, false);
});

test("hostile webhook headers fail as authentication errors without escaping traps", async () => {
  const provider = new AgnesVideoProvider({
    transport: {},
    webhookSecret: ["synthetic-test-", "secret"].join("")
  });
  const headers = new Proxy({}, { getPrototypeOf() { throw new Error("prototype trap"); } });
  await assert.rejects(provider.verifyWebhook(Buffer.from("{}"), headers), { code: "AUTHENTICATION_FAILED" });
});

test("webhook signature is checked against the original bytes before JSON parsing", async () => {
  const secret = "synthetic-test-secret";
  const transport = new FixtureAgnesTransport({});
  const now = 1_750_000_000_000;
  const provider = new AgnesVideoProvider({ transport, webhookSecret: secret, clock: () => now });
  const rawBody = Buffer.from(JSON.stringify({
    event_id: "event-fixture-001",
    task_id: "task-fixture-001",
    video_id: "video-fixture-001",
    status: "completed"
  }));
  const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const headers = { "X-Agnes-Signature": signature, "X-Agnes-Timestamp": String(now / 1000), "X-Agnes-Nonce": "nonce-fixture-001" };
  const event = await provider.verifyWebhook(rawBody, headers);
  assert.equal(event.eventId, "event-fixture-001");
  assert.equal(event.state, "completed");
  await assert.rejects(
    provider.verifyWebhook(Buffer.from(`${rawBody.toString()} `), { ...headers, "X-Agnes-Nonce": "nonce-fixture-002" }),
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
