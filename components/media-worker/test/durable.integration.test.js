import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Pool } from "pg";
import {
  DurableWorkerStore,
  DurableWebhookInbox,
  DurableMediaRuntime,
  InMemoryPrivateObjectStore,
  MediaWorker,
  ReceiptBackedObjectStore,
  RedisQueueSignals,
  runWorkerMigrations
} from "../src/index.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisHost = process.env.TEST_REDIS_HOST;
const postgresContainer = process.env.TEST_POSTGRES_CONTAINER;
const redisContainer = process.env.TEST_REDIS_CONTAINER;
if (!databaseUrl || !redisHost || !postgresContainer || !redisContainer) {
  throw new Error("TEST_DATABASE_URL, TEST_REDIS_HOST, TEST_POSTGRES_CONTAINER, and TEST_REDIS_CONTAINER are required");
}
const execute = promisify(execFile);

const namespace = `test:${randomUUID()}`;
const redis = {
  host: redisHost,
  port: Number(process.env.TEST_REDIS_PORT ?? "6379"),
  password: process.env.TEST_REDIS_PASSWORD ?? null,
  key: `${namespace}:queue-due`
};
const request = Object.freeze({
  request_id: `${namespace}:request`,
  workspace_id: `${namespace}:workspace`,
  idempotency_key: `${namespace}:idempotency`,
  provider: "agnes",
  model: "agnes-video-v2.0",
  kind: "video",
  prompt: "Synthetic integration fixture",
  duration_seconds: 5,
  aspect_ratio: "9:16",
  client_metadata: { synthetic_note: "must-not-persist" }
});

test("PostgreSQL facts survive adapter restart while Redis signals rebuild and stale fences fail", async () => {
  let sequence = 0;
  const first = await store(() => `${namespace}:${++sequence}`, { maxAttempts: 2 });
  let restarted;
  try {
    const created = await first.createOrGet(request);
    await first.update(created.job.job_id, { deadlineAt: Date.now() + 60_000 });
    assert.equal(await first.claimSubmission(created.job.job_id, { token: "submit-1", leaseMs: 10_000 }), true);
    await first.attachProviderReference(created.job.job_id, {
      externalJobId: `${namespace}:external`,
      taskId: `${namespace}:external`,
      videoId: `${namespace}:video`,
      raw: { synthetic: "must-not-persist" }
    }, { submissionToken: "submit-1" });
    const projection = await first.pool.query(`
      SELECT request ? 'client_metadata' AS has_metadata,
             provider_reference ? 'raw' AS has_raw
      FROM worker_jobs WHERE job_id = $1
    `, [created.job.job_id]);
    assert.deepEqual(projection.rows[0], { has_metadata: false, has_raw: false });

    const inbox = new DurableWebhookInbox(first);
    const event = {
      eventId: `${namespace}:event`,
      externalJobId: `${namespace}:external`,
      videoId: `${namespace}:video`,
      state: "completed"
    };
    const accepted = await inbox.acceptAndEnqueue(event, first);
    assert.equal(accepted.accepted, true);
    assert.deepEqual(await inbox.acceptAndEnqueue(event, first), { accepted: false, duplicate: true });

    const lease1 = await first.lease({ owner: "worker-a", leaseMs: 100 });
    assert.equal(lease1.attempt, 1);
    await first.pool.query(`
      UPDATE worker_queue_messages SET leased_until = now() - interval '1 second' WHERE id = $1
    `, [lease1.id]);

    await first.signals.close();
    await first.pool.end();
    first.closePromise = Promise.resolve();
    await restartDependencies();
    restarted = await store(() => `${namespace}:restart:${++sequence}`, { maxAttempts: 2 });
    const lease2 = await restarted.lease({ owner: "worker-b", leaseMs: 10_000 });
    assert.equal(BigInt(lease2.leaseToken) > BigInt(lease1.leaseToken), true);
    assert.equal(await restarted.ack(lease1.id, lease1.leaseToken), false);

    const released = await restarted.release(lease2.id, lease2.leaseToken, {
      retryable: true,
      error: { code: "PROVIDER_UNAVAILABLE", message: "Synthetic poison", retryable: true }
    });
    assert.equal(released.deadLettered, true);
    assert.equal((await restarted.deadLetters()).length >= 1, true);
    assert.equal((await restarted.getInbox(event.eventId)).state, "dead_letter");
    assert.equal((await restarted.publicJob(created.job.job_id)).state, "failed");

    const resultRequest = {
      ...request,
      request_id: `${namespace}:result-request`,
      idempotency_key: `${namespace}:result-idempotency`
    };
    const resultJob = await restarted.createOrGet(resultRequest);
    await restarted.ensureDeadline(resultJob.job.job_id, Date.now() + 60_000);
    const running = await restarted.get(resultJob.job.job_id);
    await restarted.compareAndSet(running.job_id, {
      expectedStates: ["queued"], expectedVersion: running.version, changes: { state: "in_progress" }
    });
    const bypassed = await restarted.compareAndSet(running.job_id, {
      expectedStates: ["in_progress"], changes: {
        state: "succeeded",
        persistedOutput: { objectKey: "bypass", sha256: "b".repeat(64), access: "private" }
      }
    });
    assert.equal(bypassed.updated, false);
    const receipt = {
      asset_id: `${namespace}:asset`,
      object_key: `${namespace}/private/output.mp4`,
      sha256: "a".repeat(64),
      mime_type: "video/mp4",
      byte_size: 128,
      access: "private",
      metadata: {
        validation: "ffprobe+decode",
        probe: { width: 64, height: 64, codec: "h264", format: "mov,mp4" }
      }
    };
    await restarted.recordReceipt({
      workspaceId: request.workspace_id,
      idempotencyKey: `provider-result:${resultJob.job.job_id}`,
      jobId: resultJob.job.job_id,
      receipt
    });
    const oldResultLease = await restarted.claimResult(resultJob.job.job_id, { leaseMs: 100 });
    assert.equal(oldResultLease.claimed, true);
    await restarted.pool.query(`
      UPDATE worker_jobs SET result_leased_until = now() - interval '1 second' WHERE job_id = $1
    `, [resultJob.job.job_id]);
    const newResultLease = await restarted.claimResult(resultJob.job.job_id, { leaseMs: 10_000 });
    assert.equal(newResultLease.claimed, true);
    assert.equal(BigInt(newResultLease.fence) > BigInt(oldResultLease.fence), true);
    const terminal = {
      state: "succeeded",
      completed_at: new Date().toISOString(),
      result: { kind: "video", assets: [{ asset_id: "untrusted-asset", mime_type: "text/html", byte_size: 1 }] },
      persistedOutput: { objectKey: receipt.object_key, sha256: receipt.sha256, access: "private" }
    };
    assert.equal((await restarted.completeResult(resultJob.job.job_id, oldResultLease.leaseToken, terminal)).updated, false);
    assert.equal((await restarted.completeResult(resultJob.job.job_id, newResultLease.leaseToken, terminal)).updated, true);

    await restarted.close();
    restarted = null;
    await restartDependencies();
    const last = await store(() => `${namespace}:last:${++sequence}`, { maxAttempts: 2 });
    try {
      assert.equal((await last.publicJob(created.job.job_id)).state, "failed");
      const persistedJob = await last.publicJob(resultJob.job.job_id);
      assert.equal(persistedJob.state, "succeeded");
      assert.deepEqual(persistedJob.result.assets, [{
        asset_id: receipt.asset_id,
        mime_type: receipt.mime_type,
        byte_size: receipt.byte_size
      }]);
      assert.deepEqual(await last.getReceipt({
        workspaceId: request.workspace_id,
        idempotencyKey: `provider-result:${resultJob.job.job_id}`
      }), receipt);
      assert.equal((await last.getInbox(event.eventId)).state, "dead_letter");
    } finally {
      await last.close();
    }
  } finally {
    await restarted?.close();
    if (!first.closePromise) await first.close();
  }
});

test("Redis loss does not create success and PostgreSQL rehydrates an unacked signal", async () => {
  let sequence = 0;
  const current = await store(() => `${namespace}:rebuild:${++sequence}`);
  try {
    const queued = await current.enqueueUnique(`${namespace}:rebuild-message`, {
      kind: "provider.job",
      jobId: `${namespace}:synthetic-job`
    });
    await current.signals.replace([]);
    assert.equal(await current.signals.firstDue(Date.now() + 1000), null);
    assert.equal((await current.getMessage(queued.message.id)).state, "available");
    await current.rebuildSignals();
    assert.equal(await current.signals.firstDue(Date.now() + 1000), queued.message.id);
    assert.equal((await current.getMessage(queued.message.id)).state, "available");
    const cleanupLease = await current.lease({ owner: "rebuild-cleanup", leaseMs: 1000 });
    assert.equal(cleanupLease.id, queued.message.id);
    assert.equal(await current.ack(cleanupLease.id, cleanupLease.leaseToken), true);
    const deadlineJob = await current.createOrGet({
      ...request,
      request_id: `${namespace}:deadline-request`,
      idempotency_key: `${namespace}:deadline-idempotency`
    });
    await current.ensureDeadline(deadlineJob.job.job_id, Date.now() - 1000);
    assert.equal((await current.get(deadlineJob.job.job_id)).state, "queued");
    assert.equal((await current.publicJob(deadlineJob.job.job_id)).state, "queued");
  } finally {
    await current.close();
  }
});

test("Provider handoff is idempotent and durable runtime resumes the job after service restart", async () => {
  let sequence = 0;
  let current = await store(() => `${namespace}:handoff:${++sequence}`, { maxAttempts: 3 });
  let restarted;
  const externalEffects = new Map();
  const statusCalls = new Map();
  const resultCalls = new Map();
  let submitCalls = 0;
  let submitStarted;
  const started = new Promise((resolve) => { submitStarted = resolve; });
  const provider = {
    async submit(input, { signal } = {}) {
      submitCalls += 1;
      submitStarted();
      await waitWithSignal(80, signal);
      let reference = externalEffects.get(input.idempotency_key);
      if (!reference) {
        const suffix = externalEffects.size === 0 ? "handoff" : `control-${externalEffects.size}`;
        reference = {
          externalJobId: `${namespace}:${suffix}-external`,
          taskId: `${namespace}:${suffix}-external`,
          videoId: `${namespace}:${suffix}-video`
        };
        externalEffects.set(input.idempotency_key, reference);
      }
      return reference;
    },
    async status(reference) {
      statusCalls.set(reference.externalJobId, (statusCalls.get(reference.externalJobId) ?? 0) + 1);
      return { state: "succeeded" };
    },
    async result(reference) {
      resultCalls.set(reference.externalJobId, (resultCalls.get(reference.externalJobId) ?? 0) + 1);
      return { temporaryUrl: "https://provider.invalid/synthetic-result.mp4", mimeType: "video/mp4" };
    },
    async cancel() { return { state: "cancelled" }; },
    async verifyWebhook() { throw new Error("not used"); }
  };
  const handoffRequest = {
    ...request,
    request_id: `${namespace}:handoff-request`,
    idempotency_key: `${namespace}:handoff-idempotency`
  };
  const objects = new InMemoryPrivateObjectStore({ idFactory: () => `${namespace}:asset` });
  const workerOptions = {
    provider,
    downloader: { async download() { return { body: Buffer.from("synthetic-video"), contentType: "video/mp4", probeMetadata: { width: 64, height: 64, codec: "h264", format: "mov,mp4" } }; } },
    poll: {
      timeoutMs: 10_000,
      submissionLeaseMs: 30,
      resultLeaseMs: 1000,
      initialMs: 1,
      maxMs: 1,
      jitter: 0
    }
  };
  try {
    const originalAttach = current.attachProviderReference.bind(current);
    let interruptAttach = true;
    current.attachProviderReference = async (...args) => {
      if (interruptAttach) {
        interruptAttach = false;
        throw new Error("synthetic crash after Provider acceptance");
      }
      return await originalAttach(...args);
    };
    const firstWorker = new MediaWorker({
      ...workerOptions,
      jobs: current,
      queue: current,
      webhookInbox: new DurableWebhookInbox(current),
      objectStore: new ReceiptBackedObjectStore({ objects, receipts: current })
    });
    const interrupted = firstWorker.submit(handoffRequest);
    await started;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const internal = await current.pool.query(`
      SELECT job_id FROM worker_jobs WHERE workspace_id = $1 AND idempotency_key = $2
    `, [handoffRequest.workspace_id, handoffRequest.idempotency_key]);
    assert.equal(await current.claimSubmission(internal.rows[0].job_id, {
      token: "concurrent-takeover",
      leaseMs: 1000
    }), false);
    await assert.rejects(interrupted, { code: "PROVIDER_UNAVAILABLE", retryable: true });
    assert.equal((await current.get(internal.rows[0].job_id)).state, "queued");

    current.attachProviderReference = originalAttach;
    const accepted = await firstWorker.submit(handoffRequest);
    assert.equal(accepted.state, "queued");
    assert.equal(submitCalls, 2);
    assert.equal(externalEffects.size, 1);
    const durableMessage = await current.pool.query(`
      SELECT id, payload, state FROM worker_queue_messages WHERE unique_key = $1
    `, [`job:${accepted.job_id}`]);
    assert.equal(durableMessage.rowCount, 1);
    assert.deepEqual(durableMessage.rows[0].payload, { kind: "provider.job", jobId: accepted.job_id });

    await current.close();
    current = null;
    await restartDependencies();
    restarted = await store(() => `${namespace}:resume:${++sequence}`, { maxAttempts: 3 });
    const resumedWorker = new MediaWorker({
      ...workerOptions,
      jobs: restarted,
      queue: restarted,
      webhookInbox: new DurableWebhookInbox(restarted),
      objectStore: new ReceiptBackedObjectStore({ objects, receipts: restarted })
    });
    const controlPlaneTasks = activeControlPlanePort({
      id: `${namespace}:control-task`,
      type: "generation",
      workspaceId: request.workspace_id,
      createdAt: new Date().toISOString(),
      timeoutSeconds: 60,
      input: {
        provider: "agnes",
        model: "agnes-video-v2.0",
        kind: "video",
        prompt: "Synthetic Control Plane fixture"
      }
    });
    const runtime = new DurableMediaRuntime({
      queue: restarted,
      worker: resumedWorker,
      workerId: `${namespace}:runtime-worker`,
      providerReady: () => true,
      controlPlaneTasks,
      owner: `${namespace}:queue-owner`,
      leaseMs: 1000,
      renewEveryMs: 100,
      idleMs: 5,
      taskRuntime: { idleMs: 5, leaseSeconds: 1, renewEveryMs: 10, observeEveryMs: 5 }
    });
    runtime.start();
    await waitFor(async () =>
      (await restarted.publicJob(accepted.job_id)).state === "succeeded" &&
      controlPlaneTasks.completed !== null,
    15_000);
    await runtime.stop();
    assert.equal((await restarted.getMessage(durableMessage.rows[0].id)).state, "completed");
    assert.equal((await restarted.publicJob(accepted.job_id)).state, "succeeded");
    assert.equal(controlPlaneTasks.completed.state, "succeeded");
    assert.equal(controlPlaneTasks.renewals >= 1, true);
    const controlExternalId = `${namespace}:control-1-external`;
    assert.equal(statusCalls.get(controlExternalId), 1);
    assert.equal(resultCalls.get(controlExternalId), 1);
    const controlQueue = await restarted.pool.query(`
      SELECT q.state
      FROM worker_jobs j
      JOIN worker_queue_messages q ON q.unique_key = 'job:' || j.job_id
      WHERE j.workspace_id = $1 AND j.idempotency_key = $2
    `, [request.workspace_id, `control-task:${namespace}:control-task`]);
    assert.equal(controlQueue.rows[0].state, "completed");
    await assert.rejects(() => controlPlaneTasks.completeTaskLease({
      ...controlPlaneTasks.completed,
      leaseToken: "1"
    }), /stale task lease/);
  } finally {
    await restarted?.close();
    await current?.close();
  }
});

test("stale queue fences cannot commit terminal facts and actual durable shutdown defers work", async () => {
  let sequence = 0;
  const current = await store(() => `${namespace}:fence:${++sequence}`, { maxAttempts: 3 });
  try {
    const fencedJob = await current.createOrGet({
      ...request,
      request_id: `${namespace}:fenced-request`,
      idempotency_key: `${namespace}:fenced-idempotency`
    });
    await current.ensureDeadline(fencedJob.job.job_id, Date.now() + 60_000);
    const queued = await current.enqueueUnique(`${namespace}:fenced-message`, {
      kind: "provider.job",
      jobId: fencedJob.job.job_id
    });
    const oldLease = await current.lease({ owner: "old-holder", leaseMs: 100 });
    await current.pool.query(
      "UPDATE worker_queue_messages SET leased_until = now() - interval '1 second' WHERE id = $1",
      [oldLease.id]
    );
    const newLease = await current.lease({ owner: "new-holder", leaseMs: 10_000 });
    const version = (await current.get(fencedJob.job.job_id)).version;
    const terminal = {
      expectedStates: ["queued", "in_progress"],
      expectedVersion: version,
      changes: {
        state: "failed",
        completed_at: new Date().toISOString(),
        error: { code: "PROVIDER_UNAVAILABLE", message: "synthetic terminal", retryable: true }
      },
      messageId: queued.message.id
    };
    assert.equal((await current.transitionAndAcknowledge(fencedJob.job.job_id, {
      ...terminal,
      leaseToken: oldLease.leaseToken
    })).updated, false);
    assert.equal((await current.get(fencedJob.job.job_id)).state, "queued");
    assert.equal((await current.transitionAndAcknowledge(fencedJob.job.job_id, {
      ...terminal,
      leaseToken: newLease.leaseToken
    })).updated, true);
    assert.equal((await current.getMessage(queued.message.id)).state, "completed");

    const expiryRequest = {
      ...request,
      request_id: `${namespace}:expiry-request`,
      idempotency_key: `${namespace}:expiry-idempotency`
    };
    const expiryWorker = new MediaWorker({
      provider: {
        async submit() {
          return {
            externalJobId: `${namespace}:expiry-external`,
            taskId: `${namespace}:expiry-external`,
            videoId: `${namespace}:expiry-video`
          };
        },
        async status() { assert.fail("expired work must not poll Provider"); },
        async result() { assert.fail("expired work must not fetch a result"); },
        async cancel() { return { state: "cancelled" }; },
        async verifyWebhook() { throw new Error("not used"); }
      },
      jobs: current,
      queue: current,
      webhookInbox: new DurableWebhookInbox(current),
      downloader: { async download() { throw new Error("not used"); } },
      objectStore: new ReceiptBackedObjectStore({
        objects: new InMemoryPrivateObjectStore(),
        receipts: current
      }),
      poll: { timeoutMs: 60_000, submissionLeaseMs: 1000 }
    });
    const expiryJob = await expiryWorker.submit(expiryRequest);
    const expiryMessageRow = await current.pool.query(
      "SELECT id FROM worker_queue_messages WHERE unique_key = $1",
      [`job:${expiryJob.job_id}`]
    );
    const expiryMessageId = expiryMessageRow.rows[0].id;
    await current.pool.query(
      "UPDATE worker_jobs SET deadline_at = now() - interval '1 second' WHERE job_id = $1",
      [expiryJob.job_id]
    );
    const expiryOldLease = await current.lease({ owner: "expiry-old", leaseMs: 100 });
    assert.equal(expiryOldLease.id, expiryMessageId);
    await current.pool.query(
      "UPDATE worker_queue_messages SET leased_until = now() - interval '1 second' WHERE id = $1",
      [expiryMessageId]
    );
    const expiryNewLease = await current.lease({ owner: "expiry-new", leaseMs: 10_000 });
    assert.equal(expiryNewLease.id, expiryMessageId);
    await assert.rejects(
      () => expiryWorker.run(expiryJob.job_id, { message: expiryOldLease }),
      { code: "PROVIDER_UNAVAILABLE", retryable: true }
    );
    assert.equal((await current.get(expiryJob.job_id)).state, "queued");
    assert.equal((await current.getMessage(expiryMessageId)).state, "leased");
    const expired = await expiryWorker.run(expiryJob.job_id, { message: expiryNewLease });
    assert.equal(expired.state, "expired");
    assert.equal((await current.getMessage(expiryMessageId)).state, "completed");

    let statusStarted;
    const active = new Promise((resolve) => { statusStarted = resolve; });
    const provider = {
      async submit() {
        return {
          externalJobId: `${namespace}:shutdown-external`,
          taskId: `${namespace}:shutdown-external`,
          videoId: `${namespace}:shutdown-video`
        };
      },
      async status(_reference, { signal } = {}) {
        statusStarted();
        return await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("shutdown")), { once: true });
        });
      },
      async result() { throw new Error("not reached"); },
      async cancel() { return { state: "cancelled" }; },
      async verifyWebhook() { throw new Error("not used"); }
    };
    const shutdownWorker = new MediaWorker({
      provider,
      jobs: current,
      queue: current,
      webhookInbox: new DurableWebhookInbox(current),
      downloader: { async download() { throw new Error("not used"); } },
      objectStore: new ReceiptBackedObjectStore({
        objects: new InMemoryPrivateObjectStore(),
        receipts: current
      }),
      poll: { timeoutMs: 60_000, submissionLeaseMs: 1000 }
    });
    const shutdownJob = await shutdownWorker.submit({
      ...request,
      request_id: `${namespace}:shutdown-request`,
      idempotency_key: `${namespace}:shutdown-idempotency`
    });
    const runtime = new DurableMediaRuntime({
      queue: current,
      worker: shutdownWorker,
      workerId: `${namespace}:shutdown-runtime`,
      providerReady: () => true,
      controlPlaneTasks: idleControlPlanePort(),
      owner: `${namespace}:shutdown-owner`,
      leaseMs: 1000,
      renewEveryMs: 100,
      idleMs: 5,
      shutdownTimeoutMs: 1000,
      taskRuntime: { idleMs: 5, shutdownTimeoutMs: 1000 }
    });
    runtime.start();
    await active;
    await runtime.stop();
    const shutdownMessage = await current.pool.query(
      "SELECT id FROM worker_queue_messages WHERE unique_key = $1",
      [`job:${shutdownJob.job_id}`]
    );
    assert.equal((await current.getMessage(shutdownMessage.rows[0].id)).state, "available");
    assert.equal((await current.getMessage(shutdownMessage.rows[0].id)).attempt, 0);
    assert.equal((await current.get(shutdownJob.job_id)).state, "queued");
  } finally {
    await current.close();
  }
});

test("migration startup is serialized and rejects missing, changed, or partially failing files", async () => {
  const current = await store(() => `${namespace}:migration`);
  const base = await mkdtemp(join(tmpdir(), "worker-migrations-"));
  const source = await readFile(new URL("../migrations/001_worker_durability.sql", import.meta.url), "utf8");
  const webhookSource = await readFile(new URL("../migrations/002_webhook_replay_constraints.sql", import.meta.url), "utf8");
  try {
    await Promise.all([runWorkerMigrations(current.pool), runWorkerMigrations(current.pool)]);

    const empty = await mkdtemp(join(base, "empty-"));
    await assert.rejects(() => runWorkerMigrations(current.pool, { migrationsPath: empty }), /migration is missing/);

    const changed = await mkdtemp(join(base, "changed-"));
    await writeFile(join(changed, "001_worker_durability.sql"), `${source}\n-- changed checksum\n`);
    await writeFile(join(changed, "002_webhook_replay_constraints.sql"), webhookSource);
    await assert.rejects(() => runWorkerMigrations(current.pool, { migrationsPath: changed }), /checksum mismatch/);

    const failing = await mkdtemp(join(base, "failing-"));
    await writeFile(join(failing, "001_worker_durability.sql"), source);
    await writeFile(join(failing, "002_webhook_replay_constraints.sql"), webhookSource);
    await writeFile(join(failing, "003_failure_probe.sql"), `
      CREATE TABLE worker_migration_rollback_probe(id INTEGER);
      SELECT definitely_missing_worker_function();
    `);
    await assert.rejects(() => runWorkerMigrations(current.pool, { migrationsPath: failing }));
    const rollback = await current.pool.query(`
      SELECT to_regclass('public.worker_migration_rollback_probe') AS probe,
        EXISTS(SELECT 1 FROM worker_schema_migrations WHERE name = '003_failure_probe.sql') AS recorded
    `);
    assert.deepEqual(rollback.rows[0], { probe: null, recorded: false });
  } finally {
    await rm(base, { recursive: true, force: true });
    await current.close();
  }
});

async function store(idFactory, options = {}) {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const signals = new RedisQueueSignals(redis);
  return await new DurableWorkerStore({ pool, signals, idFactory, ...options }).initialize();
}

async function restartDependencies() {
  const restartRequest = process.env.TEST_DEPENDENCY_RESTART_REQUEST;
  const restartComplete = process.env.TEST_DEPENDENCY_RESTART_COMPLETE;
  if (restartRequest && restartComplete) {
    const nonce = randomUUID();
    await rm(restartComplete, { force: true });
    await writeFile(restartRequest, nonce, "utf8");
    const restartDeadline = Date.now() + 30_000;
    while (Date.now() < restartDeadline) {
      try {
        if ((await readFile(restartComplete, "utf8")) === nonce) break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    let completed = false;
    try { completed = (await readFile(restartComplete, "utf8")) === nonce; } catch { /* handled below */ }
    if (!completed) throw new Error("Dependency restart broker did not complete within 30 seconds");
  } else {
    await execute("docker", ["restart", postgresContainer, redisContainer], { timeout: 30_000 });
  }
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    const candidatePool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 1000 });
    const candidateSignals = new RedisQueueSignals(redis);
    try {
      await candidatePool.query("SELECT 1");
      await candidateSignals.connect();
      await candidateSignals.ping();
      await candidatePool.end();
      await candidateSignals.close();
      return;
    } catch (error) {
      lastError = error;
      await candidatePool.end().catch(() => {});
      await candidateSignals.close().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error("Disposable PostgreSQL/Redis did not recover after restart", { cause: lastError });
}

function idleControlPlanePort() {
  return {
    capability: "generation",
    async claimTask({ taskType }) { assert.equal(taskType, "generation"); return null; },
    async renewTaskLease() { throw new Error("no task was claimed"); },
    async completeTaskLease() { throw new Error("no task was claimed"); }
  };
}

function activeControlPlanePort(task) {
  let offered = false;
  const port = {
    capability: "generation",
    completed: null,
    renewals: 0,
    async claimTask({ workerId, taskType }) {
      assert.equal(taskType, "generation");
      if (offered) return null;
      offered = true;
      return { ...task, leaseOwner: workerId, leaseToken: "2" };
    },
    async renewTaskLease(input) {
      if (input.leaseToken !== "2" || port.completed) throw new Error("stale task lease");
      port.renewals += 1;
      return { leaseToken: "2" };
    },
    async completeTaskLease(input) {
      if (input.leaseToken !== "2" || port.completed) throw new Error("stale task lease");
      port.completed = structuredClone(input);
      return { id: input.taskId, status: input.state };
    }
  };
  return port;
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("condition was not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitWithSignal(ms, signal) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("Provider submit aborted"));
    }, { once: true });
  });
}
