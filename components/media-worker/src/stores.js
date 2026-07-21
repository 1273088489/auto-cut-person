import { createHash, randomUUID } from "node:crypto";
import { sanitizeErrorContract } from "../../contracts/security/v1/sanitizer.mjs";
import { exponentialBackoff } from "./backoff.js";

const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "expired"]);
const TRANSITIONS = Object.freeze({
  queued: new Set(["in_progress", "failed", "cancelled", "expired"]),
  in_progress: new Set(["succeeded", "failed", "cancelled", "expired"]),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  expired: new Set()
});
const clone = (value) => structuredClone(value);

export class InMemoryJobStore {
  constructor({ idFactory = () => randomUUID(), clock = () => Date.now() } = {}) {
    this.idFactory = idFactory;
    this.clock = clock;
    this.jobs = new Map();
    this.idempotency = new Map();
    this.externalJobs = new Map();
  }

  createOrGet(request) {
    const indexKey = `${request.workspace_id}:${request.idempotency_key}`;
    const fingerprint = stableFingerprint(request);
    const existingId = this.idempotency.get(indexKey);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing.requestFingerprint !== fingerprint) {
        const error = new Error("idempotency key is already used with different input");
        error.code = "IDEMPOTENCY_CONFLICT";
        throw error;
      }
      return { created: false, job: clone(existing) };
    }

    const now = this.clock();
    const job = {
      job_id: `job_${this.idFactory()}`,
      request_id: request.request_id,
      workspace_id: request.workspace_id,
      idempotency_key: request.idempotency_key,
      provider: request.provider,
      model: request.model,
      kind: request.kind,
      state: "queued",
      attempt: 1,
      created_at: toIso(now),
      updated_at: toIso(now),
      version: 1,
      requestFingerprint: fingerprint,
      request: clone(request)
    };
    this.jobs.set(job.job_id, job);
    this.idempotency.set(indexKey, job.job_id);
    return { created: true, job: clone(job) };
  }

  get(jobId) {
    const job = this.jobs.get(jobId);
    return job ? clone(job) : null;
  }

  findByExternalId(externalJobId) {
    const jobId = this.externalJobs.get(externalJobId);
    return jobId ? this.get(jobId) : null;
  }

  ensureDeadline(jobId, deadlineAt) {
    const current = this.jobs.get(jobId);
    if (!current) return null;
    if (current.deadlineAt !== undefined) return clone(current);
    return this.#write(current, { deadlineAt });
  }

  claimSubmission(jobId, { token, leaseMs }) {
    const current = this.jobs.get(jobId);
    const now = this.clock();
    if (!current || current.state !== "queued" || current.providerReference ||
        current.deadlineAt <= now ||
        current.submissionLeaseToken && current.submissionLeasedUntil > now) return false;
    this.#write(current, {
      submissionLeaseToken: token,
      submissionLeasedUntil: now + leaseMs
    });
    return true;
  }

  renewSubmission(jobId, token, leaseMs) {
    const current = this.jobs.get(jobId);
    const now = this.clock();
    if (!current || current.submissionLeaseToken !== token ||
        current.submissionLeasedUntil <= now || current.deadlineAt <= now) return false;
    this.#write(current, {
      submissionLeasedUntil: Math.min(current.deadlineAt, now + leaseMs)
    });
    return true;
  }

  releaseSubmission(jobId, token) {
    const current = this.jobs.get(jobId);
    if (!current || current.submissionLeaseToken !== token) return false;
    this.#write(current, { submissionLeaseToken: null, submissionLeasedUntil: null });
    return true;
  }

  failSubmission(jobId, token, changes) {
    const current = this.jobs.get(jobId);
    const now = this.clock();
    if (!current || current.state !== "queued" || current.submissionLeaseToken !== token ||
        current.submissionLeasedUntil <= now || current.deadlineAt <= now) {
      return { updated: false, job: current ? clone(current) : null };
    }
    return {
      updated: true,
      job: this.#write(current, {
        ...changes,
        state: "failed",
        submissionLeaseToken: null,
        submissionLeasedUntil: null
      })
    };
  }

  update(jobId, changes) {
    const current = this.jobs.get(jobId);
    if (!current) return null;
    if (Object.hasOwn(changes, "state") && changes.state !== current.state) {
      return this.compareAndSet(jobId, { expectedStates: [current.state], changes }).job;
    }
    return this.#write(current, changes);
  }

  compareAndSet(jobId, { expectedStates, expectedVersion, changes }) {
    const current = this.jobs.get(jobId);
    if (!current) return { updated: false, job: null };
    if (expectedStates && !expectedStates.includes(current.state)) return { updated: false, job: clone(current) };
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      return { updated: false, job: clone(current) };
    }
    const nextState = changes.state ?? current.state;
    if (nextState !== current.state && !TRANSITIONS[current.state]?.has(nextState)) {
      return { updated: false, job: clone(current) };
    }
    return { updated: true, job: this.#write(current, changes) };
  }

  attachProviderReference(jobId, providerReference, { submissionToken = null } = {}) {
    const current = this.jobs.get(jobId);
    if (!current) return { updated: false, job: null };
    if (current.providerReference) {
      const same = stableFingerprint(current.providerReference) === stableFingerprint(providerReference);
      return { updated: false, conflict: !same, job: clone(current) };
    }
    const externalJobId = providerReference?.externalJobId;
    if (typeof externalJobId !== "string" || externalJobId === "") {
      throw new TypeError("providerReference.externalJobId is required");
    }
    if (submissionToken !== null && (
      current.submissionLeaseToken !== submissionToken ||
      current.submissionLeasedUntil <= this.clock()
    )) return { updated: false, conflict: false, job: clone(current) };
    const existingJobId = this.externalJobs.get(externalJobId);
    if (existingJobId && existingJobId !== jobId) {
      return { updated: false, conflict: true, job: clone(current) };
    }
    this.externalJobs.set(externalJobId, jobId);
    return {
      updated: true,
      conflict: false,
      job: this.#write(current, {
        providerReference: clone(providerReference),
        external_job_id: externalJobId,
        submissionLeaseToken: null,
        submissionLeasedUntil: null
      })
    };
  }

  claimResult(jobId, { token, leaseMs, now = this.clock() }) {
    const current = this.jobs.get(jobId);
    if (!current || TERMINAL_STATES.has(current.state)) return false;
    if (current.resultLeaseToken && current.resultLeasedUntil > now) return false;
    this.#write(current, { resultLeaseToken: token, resultLeasedUntil: now + leaseMs });
    return true;
  }

  completeResult(jobId, token, changes, { now = this.clock() } = {}) {
    const current = this.jobs.get(jobId);
    if (!current || current.resultLeaseToken !== token || current.resultLeasedUntil <= now) {
      return { updated: false, job: current ? clone(current) : null };
    }
    return this.compareAndSet(jobId, {
      expectedStates: ["in_progress"],
      expectedVersion: current.version,
      changes: { ...changes, resultLeaseToken: null, resultLeasedUntil: null }
    });
  }

  completeStructuredResult(jobId, token, changes, { now = this.clock() } = {}) {
    const current = this.jobs.get(jobId);
    if (!current || current.resultLeaseToken !== token || current.resultLeasedUntil <= now) {
      return { updated: false, job: current ? clone(current) : null };
    }
    if (!changes?.result || typeof changes.result !== "object" || Array.isArray(changes.result)) throw new TypeError("structured result is required");
    return this.compareAndSet(jobId, {
      expectedStates: ["in_progress"], expectedVersion: current.version,
      changes: { state: "succeeded", completed_at: changes.completed_at, result: clone(changes.result), resultLeaseToken: null, resultLeasedUntil: null }
    });
  }

  releaseResult(jobId, token) {
    const current = this.jobs.get(jobId);
    if (!current || current.resultLeaseToken !== token) return false;
    this.#write(current, { resultLeaseToken: null, resultLeasedUntil: null });
    return true;
  }

  publicJob(jobId) {
    const job = this.get(jobId);
    if (!job) return null;
    const {
      request,
      requestFingerprint,
      providerReference,
      persistedOutput,
      deadlineAt,
      submissionLeaseToken,
      submissionLeasedUntil,
      resultLeaseToken,
      resultLeasedUntil,
      version,
      ...result
    } = job;
    if (providerReference?.externalJobId) result.external_job_id = providerReference.externalJobId;
    return result;
  }

  #write(current, changes) {
    const next = {
      ...current,
      ...clone(changes),
      version: current.version + 1,
      updated_at: toIso(this.clock())
    };
    this.jobs.set(current.job_id, next);
    return clone(next);
  }
}

export class InMemoryWebhookInbox {
  constructor() {
    this.events = new Map();
    this.nonces = new Set();
  }

  acceptAndEnqueue(event, queue) {
    if (this.events.has(event.eventId)) return { accepted: false, duplicate: true };
    if (event.nonce && this.nonces.has(`${event.provider ?? "agnes"}:${event.nonce}`)) return { accepted: false, duplicate: true };
    // This synchronous adapter is one critical section. A durable adapter must
    // insert the inbox row and queue row in one database transaction.
    const enqueued = queue.enqueueUnique(`webhook:${event.eventId}`, event);
    if (!enqueued.created) return { accepted: false, duplicate: true };
    this.events.set(event.eventId, { state: "accepted", messageId: enqueued.message.id });
    if (event.nonce) this.nonces.add(`${event.provider ?? "agnes"}:${event.nonce}`);
    return { accepted: true, duplicate: false, messageId: enqueued.message.id };
  }

  completeAndAck(eventId, queue, messageId, leaseToken) {
    const inbox = this.events.get(eventId);
    if (!inbox || inbox.messageId !== messageId) return false;
    // No await is allowed between these operations. Durable adapters perform
    // both updates in the same transaction guarded by the lease token.
    if (!queue.ack(messageId, leaseToken)) return false;
    this.events.set(eventId, { ...inbox, state: "processed" });
    return true;
  }

  markDeadLetter(eventId, messageId, error) {
    const inbox = this.events.get(eventId);
    if (!inbox || inbox.messageId !== messageId) return false;
    this.events.set(eventId, {
      ...inbox,
      state: "dead_letter",
      error: sanitizeQueueError(error)
    });
    return true;
  }

  get(eventId) {
    const event = this.events.get(eventId);
    return event ? clone(event) : null;
  }
}

export class InMemoryJobQueue {
  constructor({
    clock = () => Date.now(),
    idFactory = () => randomUUID(),
    maxAttempts = 3,
    backoff = {},
    random = Math.random
  } = {}) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError("maxAttempts must be positive");
    this.clock = clock;
    this.idFactory = idFactory;
    this.maxAttempts = maxAttempts;
    this.backoff = { initialMs: 1000, maxMs: 30_000, multiplier: 2, jitter: 0.2, ...backoff, random };
    this.messages = new Map();
    this.uniqueKeys = new Map();
  }

  enqueueUnique(uniqueKey, payload) {
    const existingId = this.uniqueKeys.get(uniqueKey);
    if (existingId) return { created: false, message: clone(this.messages.get(existingId)) };
    const now = this.clock();
    const message = {
      id: `message_${this.idFactory()}`,
      uniqueKey,
      payload: clone(payload),
      state: "available",
      attempt: 0,
      availableAt: now,
      leaseOwner: null,
      leaseToken: null,
      leasedUntil: null,
      lastError: null
    };
    this.messages.set(message.id, message);
    this.uniqueKeys.set(uniqueKey, message.id);
    return { created: true, message: clone(message) };
  }

  lease({ owner, leaseMs = 30_000 } = {}) {
    if (typeof owner !== "string" || owner.trim() === "") throw new TypeError("queue lease owner is required");
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be positive");
    const now = this.clock();
    for (const message of this.messages.values()) {
      const available = message.state === "available" && message.availableAt <= now;
      const expired = message.state === "leased" && message.leasedUntil <= now;
      if (!available && !expired) continue;
      if (expired && message.attempt >= this.maxAttempts) {
        this.#deadLetter(message, { code: "LEASE_EXPIRED", message: "Queue lease expired at retry limit" });
        return clone(message);
      }
      message.state = "leased";
      message.attempt += 1;
      message.leaseOwner = owner;
      message.leaseToken = this.idFactory();
      message.leasedUntil = now + leaseMs;
      return clone(message);
    }
    return null;
  }

  renew(messageId, leaseToken, leaseMs = 30_000) {
    const message = this.messages.get(messageId);
    if (!this.#hasValidLease(message, leaseToken) || !Number.isFinite(leaseMs) || leaseMs <= 0) return false;
    message.leasedUntil = this.clock() + leaseMs;
    return true;
  }

  ack(messageId, leaseToken) {
    const message = this.messages.get(messageId);
    if (!this.#hasValidLease(message, leaseToken)) return false;
    message.state = "completed";
    message.completedAt = this.clock();
    message.leaseOwner = null;
    message.leaseToken = null;
    message.leasedUntil = null;
    return true;
  }

  release(messageId, leaseToken, { retryable = true, error = null, delayMs } = {}) {
    const message = this.messages.get(messageId);
    if (!this.#hasValidLease(message, leaseToken)) return { released: false, message: message ? clone(message) : null };
    message.lastError = sanitizeQueueError(error);
    if (!retryable || message.attempt >= this.maxAttempts) {
      this.#deadLetter(message, message.lastError);
      return { released: true, deadLettered: true, message: clone(message) };
    }
    const retryDelay = delayMs ?? exponentialBackoff(message.attempt - 1, this.backoff);
    message.state = "available";
    message.availableAt = this.clock() + Math.max(0, retryDelay);
    message.leaseOwner = null;
    message.leaseToken = null;
    message.leasedUntil = null;
    return { released: true, deadLettered: false, message: clone(message) };
  }

  defer(messageId, leaseToken, { delayMs = 0 } = {}) {
    const message = this.messages.get(messageId);
    if (!this.#hasValidLease(message, leaseToken)) return false;
    message.state = "available";
    message.attempt = Math.max(0, message.attempt - 1);
    message.availableAt = this.clock() + Math.max(0, delayMs);
    message.leaseOwner = null;
    message.leaseToken = null;
    message.leasedUntil = null;
    return true;
  }

  get(messageId) {
    const message = this.messages.get(messageId);
    return message ? clone(message) : null;
  }

  deadLetters() {
    return [...this.messages.values()].filter((message) => message.state === "dead_letter").map(clone);
  }

  #hasValidLease(message, leaseToken) {
    return Boolean(
      message &&
      message.state === "leased" &&
      message.leaseToken === leaseToken &&
      message.leasedUntil > this.clock()
    );
  }

  #deadLetter(message, error) {
    message.state = "dead_letter";
    message.deadLetteredAt = this.clock();
    message.lastError = sanitizeQueueError(error);
    message.leaseOwner = null;
    message.leaseToken = null;
    message.leasedUntil = null;
  }
}

export class InMemoryPrivateObjectStore {
  constructor({ idFactory = () => randomUUID() } = {}) {
    this.idFactory = idFactory;
    this.objects = new Map();
    this.idempotency = new Map();
  }

  async putPrivate({ workspaceId, body, contentType, metadata = {}, idempotencyKey }) {
    if (!isBytes(body)) throw new TypeError("private object body must be bytes");
    if (typeof idempotencyKey !== "string" || idempotencyKey === "") {
      throw new TypeError("private object idempotencyKey is required");
    }
    const bytes = Buffer.from(body);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const scopedKey = `${workspaceId}:${idempotencyKey}`;
    const existing = this.idempotency.get(scopedKey);
    if (existing) {
      if (existing.sha256 !== digest || existing.mime_type !== contentType) {
        throw new Error("idempotent object write has different content");
      }
      return clone(existing);
    }
    const objectKey = `workspaces/${workspaceId}/provider-results/${createHash("sha256").update(idempotencyKey).digest("hex")}`;
    const stored = {
      asset_id: `asset_${this.idFactory()}`,
      object_key: objectKey,
      mime_type: contentType,
      byte_size: bytes.byteLength,
      sha256: digest,
      access: "private",
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata: clone(metadata) } : {})
    };
    this.objects.set(objectKey, { body: bytes, contentType, metadata: clone(metadata), access: "private" });
    this.idempotency.set(scopedKey, stored);
    return clone(stored);
  }

  getByIdempotencyKey({ workspaceId, idempotencyKey }) {
    const stored = this.idempotency.get(`${workspaceId}:${idempotencyKey}`);
    return stored ? clone(stored) : null;
  }

  get(objectKey) {
    const value = this.objects.get(objectKey);
    return value ? { ...value, body: Buffer.from(value.body) } : null;
  }
}

function isBytes(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array;
}

function stableFingerprint(value) {
  return createHash("sha256").update(JSON.stringify(sortObject(value))).digest("hex");
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]));
  }
  return value;
}

function sanitizeQueueError(error) {
  if (!error) return null;
  return sanitizeErrorContract(error, "Queue processing failed");
}

function toIso(value) {
  return new Date(value).toISOString();
}
