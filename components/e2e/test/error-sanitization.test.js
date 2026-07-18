import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ControlPlane } from "../../control-plane/src/index.js";
import {
  AgnesVideoProvider,
  FixtureAgnesTransport,
  InMemoryJobQueue,
  InMemoryJobStore,
  InMemoryPrivateObjectStore,
  InMemoryWebhookInbox,
  MediaWorker,
  WorkerError,
  sanitizeForLog
} from "../../media-worker/src/index.js";
import { assertSafeEvidence, failureScenario, report, scenario } from "./evidence.js";

const securityFixturesUrl = new URL("../../contracts/security/v1/canary-fixtures.json", import.meta.url);

test("normalized error, API, log, audit, DLQ and fixtures reject the synthetic canary", async () => {
  const fixturesText = await readFile(securityFixturesUrl, "utf8");
  const fixtures = JSON.parse(fixturesText);
  const canary = fixtures.canary_fragments.join("");
  assert.doesNotMatch(fixturesText, new RegExp(canary), "complete runtime canary must not be stored in fixtures");

  let id = 0;
  const idFactory = () => `security-${++id}`;
  const transport = new FixtureAgnesTransport({
    submission: { task_id: "task-security-001", video_id: "video-security-001" },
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
  const provider = new AgnesVideoProvider({ transport, webhookSecret: ["synthetic-webhook-", "secret"].join("") });
  const jobs = new InMemoryJobStore({ idFactory });
  const queue = new InMemoryJobQueue({ idFactory, maxAttempts: 1 });
  const worker = new MediaWorker({
    provider,
    jobs,
    queue,
    webhookInbox: new InMemoryWebhookInbox(),
    downloader: { async download() { throw new Error("not used"); } },
    objectStore: new InMemoryPrivateObjectStore({ idFactory }),
    idFactory,
    sleep: async () => {},
    poll: { jitter: 0 }
  });
  const request = {
    request_id: "req-security-001",
    workspace_id: "ws-security-001",
    idempotency_key: "idem-security-001",
    provider: "agnes",
    model: "agnes-video-v2",
    kind: "video",
    prompt: "Synthetic security replay"
  };
  const normalized = await worker.run((await worker.submit(request)).job_id);
  assert.equal(normalized.error.code, "PROVIDER_UNAVAILABLE");
  assert.deepEqual(Object.keys(normalized.error).sort(), ["code", "details", "message", "retryable"]);
  assert.deepEqual(Object.keys(normalized.error.details), ["stage"]);
  assertSafeEvidence(normalized, failureScenario("components/media-worker", "runtime canary provider error", "normalized allowlist", normalized));

  const leased = queue.lease({ owner: "security-test" }) ?? queue.enqueueUnique("security-dlq", { fixture: true }).message;
  const active = leased.leaseToken ? leased : queue.lease({ owner: "security-test" });
  const released = queue.release(active.id, active.leaseToken, {
    retryable: false,
    error: new WorkerError("PROVIDER_REJECTED", "password=" + canary, { details: { stage: "webhook_queue", raw: canary } })
  });
  assert.equal(released.deadLettered, true);
  assert.deepEqual(Object.keys(released.message.lastError).sort(), ["code", "details", "message", "retryable"]);
  assert.deepEqual(Object.keys(released.message.lastError.details), ["stage"]);

  const plane = new ControlPlane({ idFactory, clock: () => "2026-01-15T00:00:00.000Z" });
  const actor = { userId: "security-owner" };
  const workspace = plane.createWorkspace(actor, { id: "ws-security-001", name: "Security fixture" });
  const task = plane.createTask(actor, {
    workspaceId: workspace.id,
    type: "video",
    idempotencyKey: "control-security-001"
  });
  const apiTask = plane.updateTaskStatus(actor, task.id, "in_progress", {
    source: "media-worker",
    detail: { error: normalized.error, password: canary, headers: { Authorization: "Bearer " + canary } }
  });
  const audit = plane.listAuditRecords(actor, workspace.id);
  assert.deepEqual(apiTask.statusReference.detail, {
    code: "PROVIDER_UNAVAILABLE",
    message: "token=[REDACTED]",
    retryable: true,
    stage: "provider_result"
  });
  assert.equal(Object.hasOwn(apiTask.statusReference.detail, "password"), false);
  assert.equal(Object.hasOwn(apiTask.statusReference.detail, "headers"), false);
  assert.equal(Object.hasOwn(apiTask.statusReference.detail, "raw"), false);
  assert.equal(Object.hasOwn(apiTask.statusReference.detail, "nested"), false);
  const lastAudit = audit.at(-1);
  assert.deepEqual(Object.keys(lastAudit.metadata).sort(), ["detail", "source"]);
  assert.deepEqual(Object.keys(lastAudit.metadata.detail).sort(), ["code", "message", "retryable", "stage"]);
  const logged = sanitizeForLog({ normalized, apiTask, audit, dlq: released.message });
  const boundaries = { normalized, apiTask, audit, logged, dlq: released.message };
  assert.doesNotMatch(JSON.stringify(boundaries), new RegExp(canary));
  assertSafeEvidence(normalized, failureScenario("components/e2e", "runtime canary normalized error", "safe public error", normalized));

  report(scenario(
    "components/e2e",
    "runtime fragments + shared sanitizer fixtures",
    "normalized/API/log/audit/DLQ/fixture contain no canary",
    { normalized: normalized.error.code, auditRecords: audit.length, dlq: released.deadLettered }
  ));
});
