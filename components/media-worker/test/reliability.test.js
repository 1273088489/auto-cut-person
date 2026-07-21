import assert from "node:assert/strict";
import test from "node:test";
import {
  DurableQueueRuntime,
  InMemoryJobQueue,
  InMemoryJobStore,
  InMemoryPrivateObjectStore,
  InMemoryWebhookInbox,
  MediaWorker
} from "../src/index.js";

const request = Object.freeze({
  request_id: "request-001",
  workspace_id: "workspace-001",
  idempotency_key: "idempotency-001",
  provider: "agnes",
  model: "agnes-video-v2.0",
  kind: "video",
  prompt: "Synthetic fixture prompt",
  duration_seconds: 5,
  aspect_ratio: "9:16"
});

test("expired lease tokens cannot ack and retry exhaustion moves poison messages to DLQ", () => {
  let now = 0;
  let id = 0;
  const queue = new InMemoryJobQueue({
    clock: () => now,
    idFactory: () => `id-${++id}`,
    maxAttempts: 3,
    backoff: { initialMs: 10, maxMs: 10, jitter: 0 }
  });
  const enqueued = queue.enqueueUnique("event-1", { value: 1 });
  const first = queue.lease({ owner: "worker-a", leaseMs: 10 });
  now = 10;
  assert.equal(queue.ack(first.id, first.leaseToken), false);

  const second = queue.lease({ owner: "worker-b", leaseMs: 10 });
  assert.notEqual(second.leaseToken, first.leaseToken);
  assert.equal(queue.ack(first.id, first.leaseToken), false);
  const released = queue.release(second.id, second.leaseToken, {
    retryable: true,
    error: { code: "PROVIDER_UNAVAILABLE", message: "synthetic", retryable: true }
  });
  assert.equal(released.deadLettered, false);
  assert.equal(queue.lease({ owner: "worker-c", leaseMs: 10 }), null);

  now = 20;
  const third = queue.lease({ owner: "worker-c", leaseMs: 10 });
  const exhausted = queue.release(third.id, third.leaseToken, {
    retryable: true,
    error: { code: "PROVIDER_UNAVAILABLE", message: "synthetic", retryable: true }
  });
  assert.equal(exhausted.deadLettered, true);
  assert.equal(queue.deadLetters().length, 1);
  assert.equal(queue.get(enqueued.message.id).attempt, 3);
});

test("a naturally exhausted webhook lease moves both inbox and job to a visible terminal state", async () => {
  let now = 0;
  const event = { eventId: "event-crashed", externalJobId: "task-1", videoId: "video-1", state: "in_progress" };
  const worker = makeWorker({
    clock: () => now,
    provider: providerStub({ verifyWebhook: async () => event }),
    queueOptions: { maxAttempts: 1 }
  });
  const job = await worker.submit(request);
  await worker.handleWebhook(Buffer.from("{}"), {});
  worker.queue.lease({ owner: "crashed-worker", leaseMs: 10 });
  now = 10;
  const recovered = await worker.processNextWebhook({ owner: "recovery-worker", leaseMs: 10 });
  assert.equal(recovered.deadLettered, true);
  assert.equal(worker.jobs.publicJob(job.job_id).state, "failed");
  assert.equal(worker.webhookInbox.get(event.eventId).state, "dead_letter");
});

test("job CAS prevents a stale worker from moving a terminal state backwards", () => {
  let now = 0;
  const jobs = new InMemoryJobStore({ clock: () => now, idFactory: () => "job-id" });
  const created = jobs.createOrGet(request).job;
  const running = jobs.compareAndSet(created.job_id, {
    expectedStates: ["queued"],
    expectedVersion: created.version,
    changes: { state: "in_progress" }
  });
  const succeeded = jobs.compareAndSet(created.job_id, {
    expectedStates: ["in_progress"],
    expectedVersion: running.job.version,
    changes: { state: "succeeded" }
  });
  const stale = jobs.compareAndSet(created.job_id, {
    expectedStates: ["in_progress"],
    expectedVersion: running.job.version,
    changes: { state: "cancelled" }
  });
  assert.equal(succeeded.updated, true);
  assert.equal(stale.updated, false);
  assert.equal(jobs.get(created.job_id).state, "succeeded");
});

test("concurrent idempotent submit calls invoke the provider once", async () => {
  let resolveSubmit;
  let submitCalls = 0;
  const provider = providerStub({
    submit: () => {
      submitCalls += 1;
      return new Promise((resolve) => { resolveSubmit = resolve; });
    }
  });
  const worker = makeWorker({ provider });
  const first = worker.submit(request);
  await Promise.resolve();
  const second = await worker.submit(request);
  assert.equal(submitCalls, 1);
  resolveSubmit({ externalJobId: "task-1", taskId: "task-1", videoId: "video-1" });
  const submitted = await first;
  assert.equal(second.job_id, submitted.job_id);
});

test("retryable Provider response loss keeps submission recoverable with one external effect", async () => {
  const externalEffects = new Map();
  let attempts = 0;
  const reference = { externalJobId: "task-response-loss", taskId: "task-response-loss", videoId: "video-response-loss" };
  const provider = providerStub({
    async submit(input) {
      attempts += 1;
      if (!externalEffects.has(input.idempotency_key)) externalEffects.set(input.idempotency_key, reference);
      if (attempts === 1) {
        const error = new Error("synthetic response timeout");
        error.statusCode = 503;
        throw error;
      }
      return externalEffects.get(input.idempotency_key);
    }
  });
  const worker = makeWorker({ provider });
  await assert.rejects(() => worker.submit(request), { code: "PROVIDER_UNAVAILABLE", retryable: true });
  const pending = [...worker.jobs.jobs.values()][0];
  assert.equal(pending.state, "queued");
  assert.equal(pending.providerReference, undefined);
  const recovered = await worker.submit(request);
  assert.equal(recovered.state, "queued");
  assert.equal(recovered.external_job_id, reference.externalJobId);
  assert.equal(attempts, 2);
  assert.equal(externalEffects.size, 1);
});

test("idempotency keys are workspace scoped across provider operations", () => {
  const jobs = new InMemoryJobStore({ idFactory: () => "job-id" });
  jobs.createOrGet(request);
  assert.throws(
    () => jobs.createOrGet({ ...request, provider: "other-provider", kind: "image" }),
    { code: "IDEMPOTENCY_CONFLICT" }
  );
});

test("webhook verification result is persistently deduplicated before processing", async () => {
  const event = {
    eventId: "event-1", externalJobId: "task-1", videoId: "video-1", state: "in_progress",
    raw: { token: "must-not-persist" }, result_url: "https://provider.invalid/signed"
  };
  const worker = makeWorker({ provider: providerStub({ verifyWebhook: async () => event }) });
  await worker.submit(request);
  const first = await worker.handleWebhook(Buffer.from("{}"), {});
  const duplicate = await worker.handleWebhook(Buffer.from("{}"), {});
  assert.deepEqual(first, { accepted: true, duplicate: false, messageId: first.messageId });
  assert.deepEqual(duplicate, { accepted: false, duplicate: true });
  assert.equal(worker.queue.messages.size, 1);
  const [persisted] = worker.queue.messages.values();
  assert.equal(Object.hasOwn(persisted.payload, "raw"), false);
  assert.equal(Object.hasOwn(persisted.payload, "result_url"), false);
});

test("a CAS loser is retried and cannot mark the inbox processed", async () => {
  const event = { eventId: "event-cas", externalJobId: "task-1", videoId: "video-1", state: "in_progress" };
  const worker = makeWorker({
    provider: providerStub({ verifyWebhook: async () => event }),
    queueOptions: { backoff: { initialMs: 1, maxMs: 1, jitter: 0 } }
  });
  await worker.submit(request);
  await worker.handleWebhook(Buffer.from("{}"), {});
  const original = worker.jobs.compareAndSet.bind(worker.jobs);
  worker.jobs.compareAndSet = (jobId, input) => {
    if (input.changes.state === "in_progress") {
      return { updated: false, job: worker.jobs.get(jobId) };
    }
    return original(jobId, input);
  };
  const result = await worker.processNextWebhook({ owner: "worker-cas", leaseMs: 100 });
  assert.equal(result.retryScheduled, true);
  assert.equal(worker.webhookInbox.get(event.eventId).state, "accepted");
  assert.equal([...worker.queue.messages.values()][0].state, "available");
});

test("cancel and poll states fail closed unless they are normalized", async () => {
  const cancelling = makeWorker({ provider: providerStub({ cancel: async () => ({ state: "processing_elsewhere" }) }) });
  const cancelJob = await cancelling.submit(request);
  await assert.rejects(() => cancelling.cancel(cancelJob.job_id), { code: "OUTPUT_VALIDATION_FAILED" });

  const polling = makeWorker({
    provider: providerStub({ status: async () => ({ state: "mystery" }) }),
    poll: { maxAttempts: 1 }
  });
  const pollJob = await polling.submit({ ...request, idempotency_key: "unknown-state-key" });
  const result = await polling.run(pollJob.job_id);
  assert.equal(result.state, "failed");
  assert.equal(result.error.code, "OUTPUT_VALIDATION_FAILED");
});

test("retryable output download is backed off and then persisted exactly once", async () => {
  let now = 0;
  let downloads = 0;
  const provider = providerStub({
    verifyWebhook: async () => ({
      eventId: "event-complete",
      externalJobId: "task-1",
      videoId: "video-1",
      state: "succeeded"
    }),
    result: async () => ({ temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" })
  });
  const worker = makeWorker({
    provider,
    clock: () => now,
    queueOptions: { maxAttempts: 3, backoff: { initialMs: 10, maxMs: 10, jitter: 0 } },
    downloader: {
      async download() {
        downloads += 1;
        if (downloads === 1) throw new Error("synthetic temporary failure");
        return { body: Buffer.from("fixture-video"), contentType: "video/mp4" };
      }
    }
  });
  const job = await worker.submit(request);
  await worker.handleWebhook(Buffer.from("{}"), {});

  const retry = await worker.processNextWebhook({ owner: "worker-a", leaseMs: 100 });
  assert.equal(retry.retryScheduled, true);
  assert.equal(worker.jobs.publicJob(job.job_id).state, "in_progress");
  assert.equal(worker.queue.lease({ owner: "too-early", leaseMs: 100 }), null);

  now = 10;
  const completed = await worker.processNextWebhook({ owner: "worker-b", leaseMs: 100 });
  assert.equal(completed.job.state, "succeeded");
  assert.equal(worker.objectStore.objects.size, 1);
  assert.equal(worker.webhookInbox.get("event-complete").state, "processed");
});

test("webhook result persistence abort defers before acknowledgement and keeps inbox recoverable", async () => {
  let resultStarted;
  const activeResult = new Promise((resolve) => { resultStarted = resolve; });
  const event = {
    eventId: "event-shutdown-result",
    externalJobId: "task-1",
    videoId: "video-1",
    state: "succeeded"
  };
  const worker = makeWorker({
    provider: providerStub({
      verifyWebhook: async () => event,
      async result(_reference, { signal } = {}) {
        resultStarted();
        return await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("shutdown")), { once: true });
        });
      }
    })
  });
  const job = await worker.submit(request);
  await worker.handleWebhook(Buffer.from("{}"), {});
  const runtime = new DurableQueueRuntime({
    queue: worker.queue,
    owner: "webhook-shutdown-worker",
    leaseMs: 100,
    renewEveryMs: 20,
    idleMs: 1,
    shutdownTimeoutMs: 100,
    handler: async (message, context) => {
      await worker.processWebhookMessage(message, context);
      return { settled: true };
    }
  });
  runtime.start();
  await activeResult;
  await runtime.stop();
  const [message] = worker.queue.messages.values();
  assert.equal(message.state, "available");
  assert.equal(message.attempt, 0);
  assert.equal(worker.webhookInbox.get(event.eventId).state, "accepted");
  assert.equal(worker.jobs.publicJob(job.job_id).state, "in_progress");
});

test("empty or mismatched downloads cannot become successful assets", async () => {
  for (const downloaded of [
    { body: Buffer.alloc(0), contentType: "video/mp4" },
    { body: Buffer.from("html"), contentType: "text/html" }
  ]) {
    const worker = makeWorker({
      provider: providerStub({
        status: async () => ({ state: "succeeded" }),
        result: async () => ({ temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" })
      }),
      downloader: { async download() { return downloaded; } },
      poll: { maxAttempts: 1 }
    });
    const job = await worker.submit({ ...request, idempotency_key: `invalid-${downloaded.contentType}` });
    const failed = await worker.run(job.job_id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error.code, "OUTPUT_VALIDATION_FAILED");
    assert.equal(worker.objectStore.objects.size, 0);
  }
});

test("a persisted receipt completes the job without downloading an expired URL again", async () => {
  let downloads = 0;
  const worker = makeWorker({
    provider: providerStub({ status: async () => ({ state: "succeeded" }) }),
    downloader: { async download() { downloads += 1; throw new Error("URL expired"); } }
  });
  const job = await worker.submit(request);
  await worker.objectStore.putPrivate({
    workspaceId: request.workspace_id,
    body: Buffer.from("persisted-fixture"),
    contentType: "video/mp4",
    idempotencyKey: `provider-result:${job.job_id}`
  });
  const completed = await worker.run(job.job_id);
  assert.equal(completed.state, "succeeded");
  assert.equal(downloads, 0);
});

test("trusted Control Plane completion exposes only a committed private receipt", async () => {
  const worker = makeWorker({
    provider: providerStub({ async status() { return { state: "completed" }; } })
  });
  const submitted = await worker.submit(request);
  await worker.run(submitted.job_id);

  const publicJob = await worker.get(submitted.job_id);
  const completion = await worker.getControlPlaneCompletion(submitted.job_id);
  assert.equal(publicJob.persistedOutput, undefined);
  assert.equal(completion.result.kind, "video");
  assert.equal(completion.receipt.access, "private");
  assert.equal(completion.receipt.mime_type, "video/mp4");
  assert.equal(completion.receipt.byte_size > 0, true);
  assert.match(completion.receipt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(completion.receipt, "temporaryUrl"), false);
});

test("an asynchronous receipt miss still downloads and persists the result", async () => {
  let downloads = 0;
  const worker = makeWorker({
    provider: providerStub({ status: async () => ({ state: "succeeded" }) }),
    downloader: {
      async download() {
        downloads += 1;
        return { body: Buffer.from("fixture"), contentType: "video/mp4" };
      }
    }
  });
  worker.objectStore.getByIdempotencyKey = async () => null;
  const job = await worker.submit(request);
  const completed = await worker.run(job.job_id);
  assert.equal(completed.state, "succeeded");
  assert.equal(downloads, 1);
  assert.equal(completed.result.assets[0].mime_type, "video/mp4");
});

test("an invalid persisted receipt cannot bypass output validation", async () => {
  const worker = makeWorker({
    provider: providerStub({ status: async () => ({ state: "succeeded" }) }),
    poll: { maxAttempts: 1 }
  });
  worker.objectStore.getByIdempotencyKey = async () => ({
    asset_id: "asset-invalid",
    object_key: "private/invalid",
    mime_type: "text/html",
    byte_size: 0,
    sha256: "0".repeat(64),
    access: "private"
  });
  const job = await worker.submit(request);
  const failed = await worker.run(job.job_id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error.code, "OUTPUT_VALIDATION_FAILED");
});

test("an expired result lease after private put cannot leave the job in progress", async () => {
  let now = 0;
  const worker = makeWorker({
    clock: () => now,
    provider: providerStub({ status: async () => ({ state: "succeeded" }) }),
    poll: { timeoutMs: 10, maxAttempts: 1, resultLeaseMs: 10 }
  });
  const putPrivate = worker.objectStore.putPrivate.bind(worker.objectStore);
  worker.objectStore.putPrivate = async (input) => {
    const stored = await putPrivate(input);
    now = 10;
    return stored;
  };
  const job = await worker.submit(request);
  const result = await worker.run(job.job_id);
  assert.equal(result.state, "failed");
  assert.equal(result.error.code, "PROVIDER_TIMEOUT");
  assert.equal(result.error.retryable, true);
});

test("result claim contention defers without consuming the failure retry budget", async () => {
  let now = 0;
  const worker = makeWorker({
    clock: () => now,
    provider: providerStub({ status: async () => ({ state: "succeeded" }) }),
    poll: {
      timeoutMs: 50,
      maxAttempts: 1,
      resultLeaseMs: 10,
      initialMs: 5,
      maxMs: 5,
      jitter: 0
    },
    sleep: async (ms) => { now += ms; }
  });
  const job = await worker.submit(request);
  const current = worker.jobs.get(job.job_id);
  worker.jobs.compareAndSet(job.job_id, {
    expectedStates: ["queued"],
    expectedVersion: current.version,
    changes: { state: "in_progress" }
  });
  assert.equal(worker.jobs.claimResult(job.job_id, { token: "crashed", leaseMs: 10, now }), true);
  const completed = await worker.run(job.job_id);
  assert.equal(completed.state, "succeeded");
  assert.equal(now, 10);
});

test("poison output enters DLQ at max attempts and leaves a visible terminal job", async () => {
  let now = 0;
  const provider = providerStub({
    verifyWebhook: async () => ({
      eventId: "event-poison",
      externalJobId: "task-1",
      videoId: "video-1",
      state: "succeeded"
    }),
    result: async () => ({ temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" })
  });
  const worker = makeWorker({
    provider,
    clock: () => now,
    queueOptions: { maxAttempts: 2, backoff: { initialMs: 5, maxMs: 5, jitter: 0 } },
    downloader: { async download() { throw new Error("synthetic persistent failure"); } }
  });
  const job = await worker.submit(request);
  await worker.handleWebhook(Buffer.from("{}"), {});
  const first = await worker.processNextWebhook({ owner: "worker-a", leaseMs: 100 });
  assert.equal(first.retryScheduled, true);
  now = 5;
  const last = await worker.processNextWebhook({ owner: "worker-b", leaseMs: 100 });
  assert.equal(last.deadLettered, true);
  assert.equal(worker.queue.deadLetters().length, 1);
  assert.equal(worker.jobs.publicJob(job.job_id).state, "failed");
  assert.equal(worker.jobs.publicJob(job.job_id).error.retryable, true);
});

test("poll deadline is absolute across waits and subsequent run calls", async () => {
  let now = 0;
  let statusCalls = 0;
  const worker = makeWorker({
    clock: () => now,
    provider: providerStub({ status: async () => { statusCalls += 1; return { state: "queued" }; } }),
    poll: { timeoutMs: 25, initialMs: 10, maxMs: 10, jitter: 0 },
    sleep: async (ms) => { now += ms; }
  });
  const job = await worker.submit(request);
  const expired = await worker.run(job.job_id);
  assert.equal(expired.state, "expired");
  const callsAtExpiry = statusCalls;
  const repeated = await worker.run(job.job_id);
  assert.equal(repeated.state, "expired");
  assert.equal(statusCalls, callsAtExpiry);
  assert.equal(now, 25);
});

test("normal queued polls do not consume the transient result retry budget", async () => {
  let now = 0;
  let polls = 0;
  let downloads = 0;
  const worker = makeWorker({
    clock: () => now,
    provider: providerStub({
      status: async () => ({ state: ++polls <= 5 ? "queued" : "succeeded" }),
      result: async () => ({ temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" })
    }),
    downloader: {
      async download() {
        if (++downloads === 1) throw new Error("one transient result failure");
        return { body: Buffer.from("fixture"), contentType: "video/mp4" };
      }
    },
    poll: { timeoutMs: 100, maxAttempts: 2, initialMs: 5, maxMs: 5, jitter: 0 },
    sleep: async (ms) => { now += ms; }
  });
  const job = await worker.submit(request);
  const completed = await worker.run(job.job_id);
  assert.equal(completed.state, "succeeded");
  assert.equal(downloads, 2);
});

test("a late cancel response cannot overwrite a concurrently completed job", async () => {
  let resolveCancel;
  const worker = makeWorker({
    provider: providerStub({ cancel: () => new Promise((resolve) => { resolveCancel = resolve; }) })
  });
  const job = await worker.submit(request);
  const cancelling = worker.cancel(job.job_id);
  while (!resolveCancel) await Promise.resolve();
  const internal = worker.jobs.get(job.job_id);
  const running = worker.jobs.compareAndSet(job.job_id, {
    expectedStates: ["queued"], expectedVersion: internal.version, changes: { state: "in_progress" }
  });
  worker.jobs.compareAndSet(job.job_id, {
    expectedStates: ["in_progress"], expectedVersion: running.job.version, changes: { state: "succeeded" }
  });
  resolveCancel({ state: "cancelled" });
  assert.equal((await cancelling).state, "succeeded");
});

function makeWorker({
  provider = providerStub(),
  clock = () => Date.now(),
  queueOptions = {},
  downloader = { async download() { return { body: Buffer.from("fixture"), contentType: "video/mp4" }; } },
  poll = {},
  sleep
} = {}) {
  let id = 0;
  const idFactory = () => `fixture-${++id}`;
  const jobs = new InMemoryJobStore({ clock, idFactory });
  const queue = new InMemoryJobQueue({ clock, idFactory, random: () => 0.5, ...queueOptions });
  const webhookInbox = new InMemoryWebhookInbox();
  const objectStore = new InMemoryPrivateObjectStore({ idFactory });
  const worker = new MediaWorker({
    provider,
    jobs,
    queue,
    webhookInbox,
    downloader,
    objectStore,
    clock,
    idFactory,
    poll: { jitter: 0, ...poll },
    output: { requireMediaValidation: false },
    ...(sleep ? { sleep } : {})
  });
  Object.assign(worker, { jobs, queue, webhookInbox, objectStore });
  return worker;
}

function providerStub(overrides = {}) {
  return {
    async submit() { return { externalJobId: "task-1", taskId: "task-1", videoId: "video-1" }; },
    async status() { return { state: "queued" }; },
    async result() { return { temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" }; },
    async cancel() { return { state: "cancelled" }; },
    async verifyWebhook() { return { eventId: "event-1", externalJobId: "task-1", videoId: "video-1", state: "queued" }; },
    ...overrides
  };
}
