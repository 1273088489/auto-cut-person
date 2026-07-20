import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  AgnesVideoProvider,
  FixtureAgnesTransport,
  FixtureDownloader,
  InMemoryJobQueue,
  InMemoryJobStore,
  InMemoryPrivateObjectStore,
  InMemoryWebhookInbox,
  MediaWorker
} from "../../media-worker/src/index.js";
import { assertSafeEvidence, failureScenario, report, scenario } from "./evidence.js";

const componentRoot = path.resolve(import.meta.dirname, "../../media-worker");
const e2eRoot = path.resolve(import.meta.dirname, "..");
const request = {
  request_id: "req_e2e_video_001", workspace_id: "ws_e2e_001", idempotency_key: "idem_e2e_video_001",
  provider: "agnes", model: "agnes-video-v2", kind: "video", prompt: "Synthetic replay video",
  duration_seconds: 5, aspect_ratio: "9:16"
};

async function fixture(name) { return JSON.parse(await readFile(path.join(componentRoot, "fixtures/agnes", name), "utf8")); }

test("replay manifest declares every required terminal and deduplication case", async () => {
  const manifest = JSON.parse(await readFile(path.join(e2eRoot, "fixtures/provider-replay-cases.json"), "utf8"));
  const context = failureScenario("components/e2e", "fixtures/provider-replay-cases.json", "all required states declared", manifest.cases.map((item) => item.state));
  assert.deepEqual(new Set(manifest.cases.map((item) => item.state)), new Set(["queued", "in_progress", "succeeded", "failed", "cancelled", "expired", "deduplicated"]), JSON.stringify(context));
  assertSafeEvidence(manifest, context);
});

function makeWorker({ polls, downloader, poll = {}, clock = () => Date.now(), sleep } = {}) {
  let id = 0;
  const idFactory = () => `e2e-${++id}`;
  const transport = new FixtureAgnesTransport({ submission: { task_id: "task-e2e-001", video_id: "video-e2e-001" }, polls });
  const provider = new AgnesVideoProvider({ transport, webhookSecret: "synthetic-webhook-secret", replayWindowMs: 300_000 });
  const jobs = new InMemoryJobStore({ idFactory, clock });
  const queue = new InMemoryJobQueue({ idFactory, clock, random: () => 0.5, backoff: { initialMs: 1, maxMs: 1, jitter: 0 }, maxAttempts: 2 });
  const webhookInbox = new InMemoryWebhookInbox();
  const objectStore = new InMemoryPrivateObjectStore({ idFactory });
  const worker = new MediaWorker({ provider, jobs, queue, webhookInbox, objectStore, clock, idFactory,
    downloader: downloader ?? new FixtureDownloader(new Map([["https://provider.invalid/fixtures/video-001.mp4", { body: Buffer.from("synthetic-mp4"), contentType: "video/mp4", probeMetadata: { probe: { streams: [{ codec_type: "video", width: 1080, height: 1920, codec_name: "h264" }], format: { duration: "5", format_name: "mp4" } }, validation: "ffprobe+decode" } }]])),
    sleep: sleep ?? (async () => {}), poll: { jitter: 0, ...poll } });
  return { worker, transport, provider, jobs, queue, webhookInbox, objectStore };
}

test("provider replay persists a completed video with redacted evidence", async () => {
  const completed = await fixture("video.poll.completed.json");
  const { worker, transport } = makeWorker({ polls: [await fixture("video.poll.queued.json"), await fixture("video.poll.in-progress.json"), completed, completed] });
  const result = await worker.run((await worker.submit(request)).job_id);
  const context = failureScenario("components/media-worker", "video.poll.completed.json", "succeeded with one submit and persisted MP4", result);
  assert.equal(result.state, "succeeded", JSON.stringify(context));
  assert.equal(result.result.assets[0].mime_type, "video/mp4", JSON.stringify(context));
  assert.equal(transport.calls.submit.length, 1, JSON.stringify(context));
  report(scenario("components/media-worker", "video.poll.completed.json", "succeeded", result));
  assertSafeEvidence({ component: "components/media-worker", fixture: "video.poll.completed.json", expected: "succeeded", actual: result });
});

test("provider replay normalizes terminal failure without leaking provider payload", async () => {
  const { worker } = makeWorker({ polls: [await fixture("video.poll.failed.json")] });
  const result = await worker.run((await worker.submit({ ...request, idempotency_key: "idem-e2e-failed" })).job_id);
  const context = failureScenario("components/media-worker", "video.poll.failed.json", "failed/PROVIDER_UNAVAILABLE", result);
  assert.equal(result.state, "failed", JSON.stringify(context));
  assert.equal(result.error.code, "PROVIDER_UNAVAILABLE", JSON.stringify(context));
  report(scenario("components/media-worker", "video.poll.failed.json", "failed/PROVIDER_UNAVAILABLE", result));
  assertSafeEvidence({ component: "components/media-worker", fixture: "video.poll.failed.json", expected: "failed/PROVIDER_UNAVAILABLE", actual: result });
});

test("retryable output failure is replayed, then succeeds exactly once", async () => {
  let attempts = 0;
  const completed = await fixture("video.poll.completed.json");
  const { worker, objectStore } = makeWorker({ polls: [completed, completed, completed, completed], downloader: { async download() { attempts += 1; if (attempts === 1) throw new Error("synthetic download failure"); return { body: Buffer.from("synthetic-mp4"), contentType: "video/mp4", probeMetadata: { probe: { streams: [{ codec_type: "video", width: 1080, height: 1920, codec_name: "h264" }], format: { duration: "5", format_name: "mp4" } }, validation: "ffprobe+decode" } }; } }, poll: { maxAttempts: 3 } });
  const job = await worker.submit({ ...request, idempotency_key: "idem-e2e-retry" });
  const result = await worker.run(job.job_id);
  const context = failureScenario("components/media-worker", "video.poll.completed.json + transient download", "two downloads, one private object, succeeded", { result, attempts, objects: objectStore.objects.size });
  assert.equal(result.state, "succeeded", JSON.stringify(context));
  assert.equal(attempts, 2, JSON.stringify(context));
  assert.equal(objectStore.objects.size, 1, JSON.stringify(context));
  report(scenario("components/media-worker", "video.poll.completed.json + transient download", "succeeded after bounded retry", result));
  assertSafeEvidence({ component: "components/media-worker", fixture: "video.poll.completed.json + transient download", expected: "succeeded after bounded retry", actual: result });
});

test("cancel and expired replay paths produce distinct terminal states", async () => {
  const cancelled = makeWorker({ polls: [] });
  const submitted = await cancelled.worker.submit({ ...request, idempotency_key: "idem-e2e-cancel" });
  const cancelledResult = await cancelled.worker.cancel(submitted.job_id);
  assert.equal(cancelledResult.state, "cancelled", JSON.stringify(failureScenario("components/media-worker", "synthetic-cancel", "cancelled", cancelledResult)));

  let now = 0;
  const expired = makeWorker({ polls: [await fixture("video.poll.queued.json")], clock: () => now, poll: { timeoutMs: 2 }, sleep: async () => { now = 3; } });
  const expiredJob = await expired.worker.submit({ ...request, idempotency_key: "idem-e2e-expired" });
  const result = await expired.worker.run(expiredJob.job_id);
  assert.equal(result.state, "expired", JSON.stringify(failureScenario("components/media-worker", "queued+deadline", "expired", result)));
  report(scenario("components/media-worker", "queued+deadline", "expired", result));
  assertSafeEvidence({ component: "components/media-worker", fixture: "queued+deadline", expected: "expired", actual: result });
});

test("duplicate submit and signed duplicate webhook are idempotent", async () => {
  const { worker, provider, queue, webhookInbox } = makeWorker({ polls: [] });
  const first = await worker.submit({ ...request, idempotency_key: "idem-e2e-duplicate" });
  const second = await worker.submit({ ...request, idempotency_key: "idem-e2e-duplicate" });
  const context = (expected, actual) => JSON.stringify(failureScenario("components/media-worker", "signed webhook duplicate", expected, actual));
  assert.equal(second.job_id, first.job_id, context("duplicate submit returns original job", { first: first.job_id, second: second.job_id }));
  const body = Buffer.from(JSON.stringify({ event_id: "evt-e2e-duplicate", task_id: "task-e2e-001", video_id: "video-e2e-001", status: "in_progress" }));
  const signature = `sha256=${createHmac("sha256", "synthetic-webhook-secret").update(body).digest("hex")}`;
  await assert.rejects(() => provider.verifyWebhook(body, {}), { code: "AUTHENTICATION_FAILED" }, context("missing signature rejected", "accepted"));
  await assert.rejects(() => provider.verifyWebhook(body, { "X-Agnes-Signature": "sha256=bad" }), { code: "AUTHENTICATION_FAILED" }, context("wrong signature rejected", "accepted"));
  await assert.rejects(() => provider.verifyWebhook(Buffer.from(`${body}x`), { "X-Agnes-Signature": signature }), { code: "AUTHENTICATION_FAILED" }, context("tampered body rejected", "accepted"));
  const webhookHeaders = { "X-Agnes-Signature": signature, "X-Agnes-Timestamp": String(Math.floor(Date.now() / 1000)), "X-Agnes-Nonce": "synthetic-nonce-01" };
  const accepted = await worker.handleWebhook(body, webhookHeaders);
  assert.equal(accepted.accepted, true, context("valid webhook accepted", accepted));
  assert.equal(accepted.duplicate, false, context("first webhook is not duplicate", accepted));
  assert.match(accepted.messageId, /^message_e2e-/, context("locatable queue message ID", accepted));
  const duplicate = await worker.handleWebhook(body, { ...webhookHeaders, "X-Agnes-Nonce": "synthetic-nonce-02" });
  assert.deepEqual(duplicate, { accepted: false, duplicate: true }, context("second webhook deduplicated", duplicate));
  assert.equal(queue.messages.size, 1, context("one queue message", queue.messages.size));
  assert.equal(webhookInbox.get("evt-e2e-duplicate").state, "accepted", context("accepted inbox record", webhookInbox.get("evt-e2e-duplicate")));
  report(scenario("components/media-worker", "signed webhook duplicate", "one accepted event and one duplicate", { accepted: 1, duplicate: 1, freshness: "provider event has no timestamp; ingress must add freshness policy" }));
});
