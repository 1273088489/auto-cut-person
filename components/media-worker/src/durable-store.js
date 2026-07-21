import { createHash, randomUUID } from "node:crypto";
import { exponentialBackoff } from "./backoff.js";
import { sanitize, sanitizeErrorContract } from "../../contracts/security/v1/sanitizer.mjs";
import { runWorkerMigrations } from "./migrations.js";

const TRANSITIONS = Object.freeze({
  queued: new Set(["in_progress", "failed", "cancelled", "expired"]),
  in_progress: new Set(["succeeded", "failed", "cancelled", "expired"])
});

export class DurableWorkerStore {
  constructor({
    pool,
    signals,
    idFactory = () => randomUUID(),
    maxAttempts = 3,
    backoff = {},
    random = Math.random,
    closeTimeoutMs = 5000
  } = {}) {
    if (!pool) throw new TypeError("pool is required");
    if (!signals) throw new TypeError("signals is required");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError("maxAttempts must be positive");
    this.pool = pool;
    this.pool.on?.("error", () => {});
    this.signals = signals;
    this.idFactory = idFactory;
    this.maxAttempts = maxAttempts;
    this.backoff = { initialMs: 1000, maxMs: 30_000, multiplier: 2, jitter: 0.2, ...backoff, random };
    this.closeTimeoutMs = positiveMillis(closeTimeoutMs, "closeTimeoutMs");
    this.closePromise = null;
  }

  async initialize() {
    await runWorkerMigrations(this.pool);
    await this.signals.connect();
    await this.rebuildSignals();
    return this;
  }

  async health() {
    const [database, redis] = await Promise.allSettled([
      this.pool.query("SELECT 1"),
      this.signals.ping()
    ]);
    return {
      ready: database.status === "fulfilled" && redis.status === "fulfilled",
      postgresql: database.status === "fulfilled" ? "ready" : "unavailable",
      redis: redis.status === "fulfilled" ? "ready" : "unavailable"
    };
  }

  async close() {
    if (!this.closePromise) {
      this.closePromise = Promise.all([
        bounded(this.signals.close(), this.closeTimeoutMs, "Redis close timed out"),
        bounded(this.pool.end(), this.closeTimeoutMs, "PostgreSQL pool close timed out")
      ]).then(() => undefined);
    }
    return this.closePromise;
  }

  async rebuildSignals() {
    const result = await this.pool.query(`
      SELECT id, extract(epoch FROM (
        CASE WHEN state = 'available' THEN available_at ELSE leased_until END
      )) * 1000 AS due_ms
      FROM worker_queue_messages
      WHERE state IN ('available', 'leased')
    `);
    await this.signals.replace(result.rows.map((row) => ({ id: row.id, dueAt: Number(row.due_ms) })));
    return result.rowCount;
  }

  async createOrGet(request) {
    const fingerprint = stableFingerprint(request);
    const persistedRequest = persistableRequest(request);
    const jobId = `job_${this.idFactory()}`;
    const result = await this.pool.query(`
      INSERT INTO worker_jobs(
        job_id, request_id, workspace_id, idempotency_key, request_fingerprint,
        request, provider, model, kind, state
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, 'queued')
      ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
      RETURNING *
    `, [
      jobId, request.request_id, request.workspace_id, request.idempotency_key,
      fingerprint, JSON.stringify(persistedRequest), request.provider, request.model, request.kind
    ]);
    if (result.rowCount === 1) return { created: true, job: jobRow(result.rows[0]) };
    const existing = await this.pool.query(`
      SELECT * FROM worker_jobs WHERE workspace_id = $1 AND idempotency_key = $2
    `, [request.workspace_id, request.idempotency_key]);
    if (existing.rows[0]?.request_fingerprint !== fingerprint) {
      const error = new Error("idempotency key is already used with different input");
      error.code = "IDEMPOTENCY_CONFLICT";
      throw error;
    }
    return { created: false, job: await this.get(existing.rows[0].job_id) };
  }

  async get(jobId) {
    const result = await this.pool.query("SELECT * FROM worker_jobs WHERE job_id = $1", [jobId]);
    return result.rowCount === 1 ? jobRow(result.rows[0]) : null;
  }

  async findByExternalId(externalJobId, provider = null) {
    const result = await this.pool.query(`
      SELECT job_id FROM worker_jobs
      WHERE external_job_id = $1 AND ($2::text IS NULL OR provider = $2)
      ORDER BY job_id LIMIT 2
    `, [externalJobId, provider]);
    return result.rowCount === 1 ? await this.get(result.rows[0].job_id) : null;
  }

  async update(jobId, changes) {
    const current = await this.get(jobId);
    if (!current) return null;
    if (changes.state === "succeeded" || Object.hasOwn(changes, "persistedOutput")) return current;
    if (changes.state && changes.state !== current.state) {
      return (await this.compareAndSet(jobId, { expectedStates: [current.state], changes })).job;
    }
    return await this.#updateKnown(jobId, current.version, changes);
  }

  async ensureDeadline(jobId, deadlineAt) {
    const result = await this.pool.query(`
      UPDATE worker_jobs SET deadline_at = coalesce(deadline_at, $2::timestamptz),
        version = CASE WHEN deadline_at IS NULL THEN version + 1 ELSE version END,
        updated_at = CASE WHEN deadline_at IS NULL THEN now() ELSE updated_at END
      WHERE job_id = $1 RETURNING *
    `, [jobId, new Date(deadlineAt).toISOString()]);
    return result.rowCount === 1 ? jobRow(result.rows[0]) : null;
  }

  async compareAndSet(jobId, { expectedStates, expectedVersion, changes }) {
    const current = await this.get(jobId);
    if (!current) return { updated: false, job: null };
    if (expectedStates && !expectedStates.includes(current.state)) return { updated: false, job: current };
    if (expectedVersion !== undefined && current.version !== expectedVersion) return { updated: false, job: current };
    const nextState = changes.state ?? current.state;
    if (nextState === "succeeded" || Object.hasOwn(changes, "persistedOutput")) {
      return { updated: false, job: current };
    }
    if (nextState !== current.state && !TRANSITIONS[current.state]?.has(nextState)) {
      return { updated: false, job: current };
    }
    const job = await this.#updateKnown(jobId, current.version, changes);
    return job ? { updated: true, job } : { updated: false, job: await this.get(jobId) };
  }

  async claimSubmission(jobId, { token, leaseMs }) {
    const result = await this.pool.query(`
      UPDATE worker_jobs
      SET submission_lease_token = $2,
          submission_leased_until = now() + make_interval(secs => $3::double precision / 1000),
          version = version + 1, updated_at = now()
      WHERE job_id = $1 AND state = 'queued' AND provider_reference IS NULL
        AND (submission_lease_token IS NULL OR submission_leased_until <= now())
        AND (deadline_at IS NULL OR deadline_at > now())
      RETURNING 1
    `, [jobId, token, positiveMillis(leaseMs, "leaseMs")]);
    return result.rowCount === 1;
  }

  async releaseSubmission(jobId, token) {
    const result = await this.pool.query(`
      UPDATE worker_jobs SET submission_lease_token = NULL, submission_leased_until = NULL,
        version = version + 1, updated_at = now()
      WHERE job_id = $1 AND submission_lease_token = $2 RETURNING 1
    `, [jobId, token]);
    return result.rowCount === 1;
  }

  async renewSubmission(jobId, token, leaseMs) {
    const result = await this.pool.query(`
      UPDATE worker_jobs
      SET submission_leased_until = LEAST(
            deadline_at,
            now() + make_interval(secs => $3::double precision / 1000)
          ),
          updated_at = now()
      WHERE job_id = $1 AND state = 'queued' AND provider_reference IS NULL
        AND submission_lease_token = $2 AND submission_leased_until > now()
        AND deadline_at > now()
      RETURNING 1
    `, [jobId, token, positiveMillis(leaseMs, "leaseMs")]);
    return result.rowCount === 1;
  }

  async failSubmission(jobId, token, { completed_at, error }) {
    const result = await this.pool.query(`
      UPDATE worker_jobs SET state = 'failed', error = $3::jsonb,
        completed_at = $4::timestamptz, submission_lease_token = NULL,
        submission_leased_until = NULL, version = version + 1, updated_at = now()
      WHERE job_id = $1 AND state = 'queued' AND submission_lease_token = $2
        AND submission_leased_until > now() AND (deadline_at IS NULL OR deadline_at > now())
      RETURNING *
    `, [jobId, token, JSON.stringify(error), completed_at]);
    return result.rowCount === 1 ? { updated: true, job: jobRow(result.rows[0]) } :
      { updated: false, job: await this.get(jobId) };
  }

  async attachProviderReference(jobId, reference, { submissionToken = null, enqueueWork = false } = {}) {
    const safeReference = persistableProviderReference(reference);
    const externalJobId = safeReference.externalJobId;
    if (typeof externalJobId !== "string" || externalJobId === "") {
      throw new TypeError("providerReference.externalJobId is required");
    }
    const client = await this.pool.connect();
    let queued = null;
    try {
      await client.query("BEGIN");
      const selected = await client.query("SELECT * FROM worker_jobs WHERE job_id = $1 FOR UPDATE", [jobId]);
      if (selected.rowCount === 0) {
        await client.query("ROLLBACK");
        return { updated: false, conflict: false, enqueued: false, job: null };
      }
      const current = selected.rows[0];
      if (current.provider_reference) {
        const conflict = stableFingerprint(current.provider_reference) !== stableFingerprint(safeReference);
        if (!conflict && enqueueWork) queued = await enqueueJobRow(client, jobId, this.idFactory, this.maxAttempts);
        await client.query("COMMIT");
        if (queued?.created) await bestEffort(this.signals.schedule(queued.row.id, new Date(queued.row.available_at).getTime()));
        return { updated: false, conflict, enqueued: Boolean(queued), job: jobRow(current) };
      }
      const result = await client.query(`
        UPDATE worker_jobs SET provider_reference = $2::jsonb, external_job_id = $3,
          submission_lease_token = NULL, submission_leased_until = NULL,
          version = version + 1, updated_at = now()
        WHERE job_id = $1 AND state = 'queued' AND provider_reference IS NULL
          AND (deadline_at IS NULL OR deadline_at > now())
          AND ($4::text IS NULL OR (submission_lease_token = $4 AND submission_leased_until > now()))
        RETURNING *
      `, [jobId, JSON.stringify(safeReference), externalJobId, submissionToken]);
      if (result.rowCount !== 1) {
        await client.query("ROLLBACK");
        return { updated: false, conflict: false, enqueued: false, job: await this.get(jobId) };
      }
      if (enqueueWork) queued = await enqueueJobRow(client, jobId, this.idFactory, this.maxAttempts);
      await client.query("COMMIT");
      if (queued?.created) await bestEffort(this.signals.schedule(queued.row.id, new Date(queued.row.available_at).getTime()));
      return {
        updated: true,
        conflict: false,
        enqueued: Boolean(queued),
        job: jobRow(result.rows[0])
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error?.code === "23505") {
        return { updated: false, conflict: true, enqueued: false, job: await this.get(jobId) };
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async claimResult(jobId, { leaseMs }) {
    const result = await this.pool.query(`
      UPDATE worker_jobs
      SET result_lease_token = (result_lease_fence + 1)::text,
          result_lease_fence = result_lease_fence + 1,
          result_leased_until = now() + make_interval(secs => $2::double precision / 1000),
          version = version + 1, updated_at = now()
      WHERE job_id = $1 AND state IN ('queued', 'in_progress')
        AND (result_lease_token IS NULL OR result_leased_until <= now())
        AND (deadline_at IS NULL OR deadline_at > now())
      RETURNING result_lease_token, result_lease_fence
    `, [jobId, positiveMillis(leaseMs, "leaseMs")]);
    return result.rowCount === 1
      ? { claimed: true, leaseToken: result.rows[0].result_lease_token, fence: String(result.rows[0].result_lease_fence) }
      : { claimed: false };
  }

  async completeResult(jobId, token, changes, { leaseContext = null } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (leaseContext && !await lockValidQueueLease(client, leaseContext)) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: await this.get(jobId) };
      }
      const selected = await client.query("SELECT * FROM worker_jobs WHERE job_id = $1 FOR UPDATE", [jobId]);
      if (selected.rowCount === 0) {
        await client.query("ROLLBACK");
        return { updated: false, job: null };
      }
      const current = selected.rows[0];
      if (current.state !== "in_progress" || current.result_lease_token !== token) {
        await client.query("ROLLBACK");
        return { updated: false, job: jobRow(current) };
      }
      const receipt = await client.query(`
        SELECT * FROM worker_object_receipts
        WHERE workspace_id = $1 AND idempotency_key = $2 AND job_id = $3 AND verified = true
        FOR UPDATE
      `, [current.workspace_id, `provider-result:${jobId}`, jobId]);
      if (receipt.rowCount !== 1) {
        await client.query("ROLLBACK");
        return { updated: false, job: jobRow(current) };
      }
      const output = changes.persistedOutput;
      if (receipt.rows[0].object_key !== output?.objectKey || receipt.rows[0].sha256 !== output?.sha256) {
        await client.query("ROLLBACK");
        return { updated: false, job: jobRow(current) };
      }
      if (current.kind === "video" && !hasVerifiedMediaMetadata(receipt.rows[0].metadata)) {
        await client.query("ROLLBACK");
        return { updated: false, job: jobRow(current) };
      }
      const safeResult = {
        kind: current.kind,
        assets: [{
          asset_id: receipt.rows[0].asset_id,
          mime_type: receipt.rows[0].mime_type,
          byte_size: Number(receipt.rows[0].byte_size)
        }]
      };
      const safeOutput = {
        objectKey: receipt.rows[0].object_key,
        sha256: receipt.rows[0].sha256,
        access: "private"
      };
      const updated = await client.query(`
        UPDATE worker_jobs SET state = 'succeeded', result = $2::jsonb,
          persisted_output = $3::jsonb, completed_at = $4::timestamptz,
          result_lease_token = NULL, result_leased_until = NULL,
          version = version + 1, updated_at = now()
        WHERE job_id = $1 AND state = 'in_progress' AND result_lease_token = $5
          AND result_leased_until > now() AND (deadline_at IS NULL OR deadline_at > now())
        RETURNING *
      `, [jobId, JSON.stringify(safeResult), JSON.stringify(safeOutput), changes.completed_at, token]);
      if (updated.rowCount !== 1) {
        await client.query("ROLLBACK");
        return { updated: false, job: jobRow(current) };
      }
      if (leaseContext && !await acknowledgeLockedMessage(client, leaseContext)) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: jobRow(current) };
      }
      await client.query("COMMIT");
      if (leaseContext) await bestEffort(this.signals.remove(leaseContext.messageId));
      return { updated: true, acknowledged: Boolean(leaseContext), job: jobRow(updated.rows[0]) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async completeStructuredResult(jobId, token, changes, { leaseContext = null } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (leaseContext && !await lockValidQueueLease(client, leaseContext)) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: await this.get(jobId) };
      }
      const selected = await client.query("SELECT * FROM worker_jobs WHERE job_id = $1 FOR UPDATE", [jobId]);
      const current = selected.rows[0];
      if (!current || current.state !== "in_progress" || current.result_lease_token !== token || current.kind !== "llm") {
        await client.query("ROLLBACK");
        return { updated: false, job: current ? jobRow(current) : null };
      }
      const result = changes?.result;
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("structured result is required");
      const updated = await client.query(`UPDATE worker_jobs SET state = 'succeeded', result = $2::jsonb, completed_at = $3::timestamptz,
        result_lease_token = NULL, result_leased_until = NULL, version = version + 1, updated_at = now()
        WHERE job_id = $1 AND state = 'in_progress' AND result_lease_token = $4 AND result_leased_until > now()
          AND (deadline_at IS NULL OR deadline_at > now()) RETURNING *`, [jobId, JSON.stringify(result), changes.completed_at, token]);
      if (updated.rowCount !== 1) { await client.query("ROLLBACK"); return { updated: false, job: jobRow(current) }; }
      if (leaseContext && !await acknowledgeLockedMessage(client, leaseContext)) { await client.query("ROLLBACK"); return { updated: false, acknowledged: false, job: jobRow(current) }; }
      await client.query("COMMIT");
      if (leaseContext) await bestEffort(this.signals.remove(leaseContext.messageId));
      return { updated: true, acknowledged: Boolean(leaseContext), job: jobRow(updated.rows[0]) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async transitionAndAcknowledge(jobId, {
    expectedStates,
    expectedVersion,
    changes,
    messageId,
    leaseToken,
    eventId = null
  }) {
    const leaseContext = { messageId, leaseToken, eventId };
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (!await lockValidQueueLease(client, leaseContext)) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: await this.get(jobId) };
      }
      const selected = await client.query("SELECT * FROM worker_jobs WHERE job_id = $1 FOR UPDATE", [jobId]);
      if (selected.rowCount === 0) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: null };
      }
      const current = selected.rows[0];
      const nextState = changes.state ?? current.state;
      const alreadyTerminal = !TRANSITIONS[current.state] && nextState === current.state;
      if (!alreadyTerminal && (
        !expectedStates?.includes(current.state) ||
        Number(current.version) !== expectedVersion ||
        (nextState !== current.state && !TRANSITIONS[current.state]?.has(nextState)) ||
        nextState === "succeeded" || Object.hasOwn(changes, "persistedOutput")
      )) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: jobRow(current) };
      }
      let updated = current;
      if (!alreadyTerminal) {
        const safeError = Object.hasOwn(changes, "error") && changes.error !== null
          ? sanitizeErrorContract(changes.error)
          : null;
        const result = await client.query(`
          UPDATE worker_jobs SET state = $3,
            error = CASE WHEN $4::boolean THEN $5::jsonb ELSE error END,
            completed_at = coalesce($6::timestamptz, completed_at),
            submission_lease_token = CASE WHEN $3 IN ('failed','cancelled','expired') THEN NULL ELSE submission_lease_token END,
            submission_leased_until = CASE WHEN $3 IN ('failed','cancelled','expired') THEN NULL ELSE submission_leased_until END,
            result_lease_token = CASE WHEN $3 IN ('failed','cancelled','expired') THEN NULL ELSE result_lease_token END,
            result_leased_until = CASE WHEN $3 IN ('failed','cancelled','expired') THEN NULL ELSE result_leased_until END,
            version = version + 1, updated_at = now()
          WHERE job_id = $1 AND version = $2::bigint RETURNING *
        `, [
          jobId, expectedVersion, nextState,
          Object.hasOwn(changes, "error"), JSON.stringify(safeError), changes.completed_at ?? null
        ]);
        if (result.rowCount !== 1) {
          await client.query("ROLLBACK");
          return { updated: false, acknowledged: false, job: await this.get(jobId) };
        }
        updated = result.rows[0];
      }
      if (!await acknowledgeLockedMessage(client, leaseContext)) {
        await client.query("ROLLBACK");
        return { updated: false, acknowledged: false, job: jobRow(current) };
      }
      await client.query("COMMIT");
      await bestEffort(this.signals.remove(messageId));
      return { updated: !alreadyTerminal, acknowledged: true, job: jobRow(updated) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseResult(jobId, token) {
    const result = await this.pool.query(`
      UPDATE worker_jobs SET result_lease_token = NULL, result_leased_until = NULL,
        version = version + 1, updated_at = now()
      WHERE job_id = $1 AND result_lease_token = $2
      RETURNING 1
    `, [jobId, token]);
    return result.rowCount === 1;
  }

  async publicJob(jobId) {
    const job = await this.get(jobId);
    if (!job) return null;
    const {
      request, requestFingerprint, providerReference, persistedOutput, deadlineAt,
      submissionLeaseToken, submissionLeasedUntil,
      resultLeaseToken, resultLeaseFence, resultLeasedUntil, version, external_job_id, ...result
    } = job;
    if (providerReference?.externalJobId) result.external_job_id = providerReference.externalJobId;
    for (const [key, value] of Object.entries(result)) {
      if (value === null) delete result[key];
    }
    return result;
  }

  async enqueueUnique(uniqueKey, payload) {
    const safePayload = projectQueuePayload(payload);
    const id = `message_${this.idFactory()}`;
    const result = await this.pool.query(`
      INSERT INTO worker_queue_messages(id, unique_key, payload, state, max_attempts)
      VALUES ($1, $2, $3::jsonb, 'available', $4)
      ON CONFLICT (unique_key) DO NOTHING RETURNING *
    `, [id, uniqueKey, JSON.stringify(safePayload), this.maxAttempts]);
    const row = result.rows[0] ?? (await this.pool.query(
      "SELECT * FROM worker_queue_messages WHERE unique_key = $1", [uniqueKey]
    )).rows[0];
    if (result.rowCount === 1) await bestEffort(this.signals.schedule(row.id, new Date(row.available_at).getTime()));
    return { created: result.rowCount === 1, message: queueRow(row) };
  }

  async lease({ owner, leaseMs = 30_000 } = {}) {
    if (typeof owner !== "string" || owner.trim() === "") throw new TypeError("queue lease owner is required");
    positiveMillis(leaseMs, "leaseMs");
    const preferred = await this.signals.firstDue(Date.now());
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(`
        SELECT * FROM worker_queue_messages
        WHERE state IN ('available', 'leased')
          AND (CASE WHEN state = 'available' THEN available_at ELSE leased_until END) <= now()
          AND ($1::text IS NULL OR id = $1)
        ORDER BY (CASE WHEN state = 'available' THEN available_at ELSE leased_until END), id
        FOR UPDATE SKIP LOCKED LIMIT 1
      `, [preferred]);
      let row = selected.rows[0];
      if (!row && preferred) {
        const fallback = await client.query(`
          SELECT * FROM worker_queue_messages
          WHERE state IN ('available', 'leased')
            AND (CASE WHEN state = 'available' THEN available_at ELSE leased_until END) <= now()
          ORDER BY (CASE WHEN state = 'available' THEN available_at ELSE leased_until END), id
          FOR UPDATE SKIP LOCKED LIMIT 1
        `);
        row = fallback.rows[0];
      }
      if (!row) {
        await client.query("COMMIT");
        return null;
      }
      if (row.state === "leased" && row.attempt >= row.max_attempts) {
        const failure = sanitizeErrorContract({
          code: "PROVIDER_UNAVAILABLE",
          message: "Queue lease expired at retry limit",
          retryable: true,
          details: { stage: "webhook_queue" }
        });
        row = await this.#deadLetter(client, row, failure);
      } else {
        const result = await client.query(`
          UPDATE worker_queue_messages
          SET state = 'leased', attempt = attempt + 1, lease_owner = $2,
            lease_token = lease_token + 1,
            leased_until = now() + make_interval(secs => $3::double precision / 1000),
            updated_at = now()
          WHERE id = $1 RETURNING *
        `, [row.id, owner, leaseMs]);
        row = result.rows[0];
      }
      await client.query("COMMIT");
      if (row.state === "leased") {
        await bestEffort(this.signals.schedule(row.id, new Date(row.leased_until).getTime()));
      } else {
        await bestEffort(this.signals.remove(row.id));
      }
      return queueRow(row);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async renew(messageId, leaseToken, leaseMs = 30_000) {
    const result = await this.pool.query(`
      UPDATE worker_queue_messages
      SET leased_until = now() + make_interval(secs => $3::double precision / 1000), updated_at = now()
      WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint AND leased_until > now()
      RETURNING *
    `, [messageId, leaseToken, positiveMillis(leaseMs, "leaseMs")]);
    if (result.rowCount === 1) {
      await bestEffort(this.signals.schedule(messageId, new Date(result.rows[0].leased_until).getTime()));
    }
    return result.rowCount === 1;
  }

  async ack(messageId, leaseToken) {
    const result = await this.pool.query(`
      UPDATE worker_queue_messages
      SET state = 'completed', completed_at = now(), lease_owner = NULL,
        leased_until = NULL, updated_at = now()
      WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint AND leased_until > now()
      RETURNING 1
    `, [messageId, leaseToken]);
    if (result.rowCount === 1) await bestEffort(this.signals.remove(messageId));
    return result.rowCount === 1;
  }

  async release(messageId, leaseToken, { retryable = true, error = null, delayMs } = {}) {
    const client = await this.pool.connect();
    let row;
    try {
      await client.query("BEGIN");
      const selected = await client.query(`
        SELECT * FROM worker_queue_messages
        WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint AND leased_until > now()
        FOR UPDATE
      `, [messageId, leaseToken]);
      if (selected.rowCount === 0) {
        await client.query("ROLLBACK");
        return { released: false, message: await this.getMessage(messageId) };
      }
      const current = selected.rows[0];
      const safeError = error ? sanitizeErrorContract(error, "Queue processing failed") : null;
      if (!retryable || current.attempt >= current.max_attempts) {
        row = await this.#deadLetter(client, current, safeError);
      } else {
        const retryDelay = delayMs ?? exponentialBackoff(current.attempt - 1, this.backoff);
        const updated = await client.query(`
          UPDATE worker_queue_messages SET state = 'available',
            available_at = now() + make_interval(secs => $2::double precision / 1000),
            lease_owner = NULL, leased_until = NULL, last_error = $3::jsonb, updated_at = now()
          WHERE id = $1 RETURNING *
        `, [messageId, Math.max(0, retryDelay), JSON.stringify(safeError)]);
        row = updated.rows[0];
      }
      await client.query("COMMIT");
    } catch (failure) {
      await client.query("ROLLBACK").catch(() => {});
      throw failure;
    } finally {
      client.release();
    }
    if (row.state === "available") {
      await bestEffort(this.signals.schedule(row.id, new Date(row.available_at).getTime()));
    } else {
      await bestEffort(this.signals.remove(row.id));
    }
    return { released: true, deadLettered: row.state === "dead_letter", message: queueRow(row) };
  }

  async defer(messageId, leaseToken, { delayMs = 0 } = {}) {
    const result = await this.pool.query(`
      UPDATE worker_queue_messages SET state = 'available', attempt = greatest(0, attempt - 1),
        available_at = now() + make_interval(secs => $3::double precision / 1000),
        lease_owner = NULL, leased_until = NULL, updated_at = now()
      WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint AND leased_until > now()
      RETURNING *
    `, [messageId, leaseToken, Math.max(0, delayMs)]);
    if (result.rowCount === 1) {
      await bestEffort(this.signals.schedule(messageId, new Date(result.rows[0].available_at).getTime()));
    }
    return result.rowCount === 1;
  }

  async getMessage(messageId) {
    const result = await this.pool.query("SELECT * FROM worker_queue_messages WHERE id = $1", [messageId]);
    return result.rowCount === 1 ? queueRow(result.rows[0]) : null;
  }

  async deadLetters() {
    const result = await this.pool.query("SELECT * FROM worker_queue_messages WHERE state = 'dead_letter' ORDER BY dead_lettered_at, id");
    return result.rows.map(queueRow);
  }

  async acceptAndEnqueue(event) {
    const safeEvent = projectWebhookEvent(event);
    const client = await this.pool.connect();
    let message;
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT message_id FROM worker_webhook_inbox WHERE event_id = $1", [safeEvent.eventId]);
      if (existing.rowCount === 1) {
        await client.query("COMMIT");
        return { accepted: false, duplicate: true };
      }
      const id = `message_${this.idFactory()}`;
      const queued = await client.query(`
        INSERT INTO worker_queue_messages(id, unique_key, payload, state, max_attempts)
        VALUES ($1, $2, $3::jsonb, 'available', $4) RETURNING *
      `, [id, `webhook:${safeEvent.eventId}`, JSON.stringify({ kind: "provider.webhook", event: safeEvent }), this.maxAttempts]);
      message = queued.rows[0];
      await client.query(`
        INSERT INTO worker_webhook_inbox(event_id, message_id, state, provider, nonce, received_at)
        VALUES ($1, $2, 'accepted', $3, $4, to_timestamp($5))
      `, [safeEvent.eventId, id, safeEvent.provider ?? null, safeEvent.nonce ?? null, safeEvent.timestamp ?? Date.now() / 1000]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error?.code === "23505") return { accepted: false, duplicate: true };
      throw error;
    } finally {
      client.release();
    }
    await bestEffort(this.signals.schedule(message.id, new Date(message.available_at).getTime()));
    return { accepted: true, duplicate: false, messageId: message.id };
  }

  async completeAndAck(eventId, _queue, messageId, leaseToken) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const acknowledged = await client.query(`
        UPDATE worker_queue_messages SET state = 'completed', completed_at = now(),
          lease_owner = NULL, leased_until = NULL, updated_at = now()
        WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint AND leased_until > now()
        RETURNING 1
      `, [messageId, leaseToken]);
      if (acknowledged.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      const inbox = await client.query(`
        UPDATE worker_webhook_inbox SET state = 'processed', processed_at = now(), updated_at = now()
        WHERE event_id = $1 AND message_id = $2 AND state = 'accepted'
        RETURNING 1
      `, [eventId, messageId]);
      if (inbox.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query("COMMIT");
      await bestEffort(this.signals.remove(messageId));
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async markDeadLetter(eventId, messageId, error) {
    const result = await this.pool.query(`
      UPDATE worker_webhook_inbox SET state = 'dead_letter', error = $3::jsonb, updated_at = now()
      WHERE event_id = $1 AND message_id = $2 AND state <> 'processed' RETURNING 1
    `, [eventId, messageId, JSON.stringify(sanitizeErrorContract(error, "Queue processing failed"))]);
    return result.rowCount === 1;
  }

  async getInbox(eventId) {
    const result = await this.pool.query("SELECT * FROM worker_webhook_inbox WHERE event_id = $1", [eventId]);
    if (result.rowCount === 0) return null;
    return {
      state: result.rows[0].state,
      messageId: result.rows[0].message_id,
      ...(result.rows[0].error ? { error: result.rows[0].error } : {})
    };
  }

  async recordReceipt({ workspaceId, idempotencyKey, receipt, jobId = null }) {
    validateReceipt(receipt);
    const result = await this.pool.query(`
      INSERT INTO worker_object_receipts(
        workspace_id, idempotency_key, job_id, asset_id, object_key,
        sha256, mime_type, byte_size, access, verified, metadata
      )
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, 'private', true, $9::jsonb
      FROM worker_jobs WHERE job_id = $3 AND workspace_id = $1
      ON CONFLICT (workspace_id, idempotency_key) DO NOTHING RETURNING *
    `, [
      workspaceId, idempotencyKey, jobId, receipt.asset_id, receipt.object_key,
      receipt.sha256, receipt.mime_type, receipt.byte_size, JSON.stringify(receipt.metadata ?? {})
    ]);
    const row = result.rows[0] ?? (await this.pool.query(`
      SELECT * FROM worker_object_receipts WHERE workspace_id = $1 AND idempotency_key = $2
    `, [workspaceId, idempotencyKey])).rows[0];
    if (!row) throw new Error("receipt job does not exist in the workspace");
    if (!sameReceipt(row, receipt)) throw new Error("idempotent receipt has different content");
    return receiptRow(row);
  }

  async getReceipt({ workspaceId, idempotencyKey }) {
    const result = await this.pool.query(`
      SELECT * FROM worker_object_receipts
      WHERE workspace_id = $1 AND idempotency_key = $2 AND verified = true
    `, [workspaceId, idempotencyKey]);
    return result.rowCount === 1 ? receiptRow(result.rows[0]) : null;
  }

  async #deadLetter(client, row, error) {
    const updated = await client.query(`
      UPDATE worker_queue_messages SET state = 'dead_letter', dead_lettered_at = now(),
        lease_owner = NULL, leased_until = NULL, last_error = $2::jsonb, updated_at = now()
      WHERE id = $1 RETURNING *
    `, [row.id, JSON.stringify(error)]);
    await client.query(`
      INSERT INTO worker_dead_letters(message_id, unique_key, payload, attempt, error)
      VALUES ($1, $2, $3::jsonb, $4, $5::jsonb)
      ON CONFLICT (message_id) DO NOTHING
    `, [row.id, row.unique_key, JSON.stringify(row.payload), row.attempt, JSON.stringify(error)]);
    await client.query(`
      UPDATE worker_webhook_inbox SET state = 'dead_letter', error = $2::jsonb, updated_at = now()
      WHERE message_id = $1 AND state <> 'processed'
    `, [row.id, JSON.stringify(error)]);
    const externalJobId = row.payload?.event?.externalJobId;
    const jobId = row.payload?.jobId;
    if (typeof externalJobId === "string" && externalJobId !== "") {
      await client.query(`
        UPDATE worker_jobs SET state = 'failed', error = $2::jsonb, completed_at = now(),
          submission_lease_token = NULL, submission_leased_until = NULL,
          result_lease_token = NULL, result_leased_until = NULL,
          version = version + 1, updated_at = now()
        WHERE external_job_id = $1 AND state IN ('queued', 'in_progress')
      `, [externalJobId, JSON.stringify(error)]);
    }
    if (typeof jobId === "string" && jobId !== "") {
      await client.query(`
        UPDATE worker_jobs SET state = 'failed', error = $2::jsonb, completed_at = now(),
          submission_lease_token = NULL, submission_leased_until = NULL,
          result_lease_token = NULL, result_leased_until = NULL,
          version = version + 1, updated_at = now()
        WHERE job_id = $1 AND state IN ('queued', 'in_progress')
      `, [jobId, JSON.stringify(error)]);
    }
    return updated.rows[0];
  }

  async #updateKnown(jobId, version, changes) {
    const state = changes.state ?? null;
    const safeError = Object.hasOwn(changes, "error") && changes.error !== null
      ? sanitizeErrorContract(changes.error)
      : null;
    const result = await this.pool.query(`
      UPDATE worker_jobs SET
        state = coalesce($3, state), deadline_at = coalesce($4::timestamptz, deadline_at),
        result = CASE WHEN $5::boolean THEN $6::jsonb ELSE result END,
        error = CASE WHEN $7::boolean THEN $8::jsonb ELSE error END,
        persisted_output = CASE WHEN $9::boolean THEN $10::jsonb ELSE persisted_output END,
        completed_at = coalesce($11::timestamptz, completed_at),
        result_lease_token = CASE WHEN $12::boolean THEN $13 ELSE result_lease_token END,
        result_leased_until = CASE WHEN $12::boolean THEN $14::timestamptz ELSE result_leased_until END,
        version = version + 1, updated_at = now()
      WHERE job_id = $1 AND version = $2::bigint RETURNING *
    `, [
      jobId, version, state, changes.deadlineAt ? new Date(changes.deadlineAt).toISOString() : null,
      Object.hasOwn(changes, "result"), JSON.stringify(changes.result ?? null),
      Object.hasOwn(changes, "error"), JSON.stringify(safeError),
      Object.hasOwn(changes, "persistedOutput"), JSON.stringify(changes.persistedOutput ?? null),
      changes.completed_at ?? null,
      Object.hasOwn(changes, "resultLeaseToken"), changes.resultLeaseToken ?? null,
      changes.resultLeasedUntil ? new Date(changes.resultLeasedUntil).toISOString() : null
    ]);
    return result.rowCount === 1 ? jobRow(result.rows[0]) : null;
  }
}

export class DurableWebhookInbox {
  constructor(store) { this.store = store; }
  acceptAndEnqueue(event) { return this.store.acceptAndEnqueue(event); }
  completeAndAck(eventId, queue, messageId, leaseToken) {
    return this.store.completeAndAck(eventId, queue, messageId, leaseToken);
  }
  markDeadLetter(eventId, messageId, error) { return this.store.markDeadLetter(eventId, messageId, error); }
  get(eventId) { return this.store.getInbox(eventId); }
}

export class ReceiptBackedObjectStore {
  constructor({ objects, receipts } = {}) {
    if (!objects || !receipts) throw new TypeError("objects and receipts are required");
    this.objects = objects;
    this.receipts = receipts;
  }

  async getByIdempotencyKey(input) {
    const committed = await this.receipts.getReceipt(input);
    if (committed) return committed;
    const stored = await this.objects.getByIdempotencyKey?.(input);
    if (!stored) return null;
    return await this.receipts.recordReceipt({
      ...input,
      jobId: input.jobId ?? jobIdFromReceiptKey(input.idempotencyKey),
      receipt: stored
    });
  }

  async putPrivate(input) {
    const stored = await this.objects.putPrivate(input);
    return await this.receipts.recordReceipt({
      workspaceId: input.workspaceId,
      idempotencyKey: input.idempotencyKey,
      jobId: input.jobId ?? jobIdFromReceiptKey(input.idempotencyKey),
      receipt: stored
    });
  }
}

function jobRow(row) {
  return {
    job_id: row.job_id,
    request_id: row.request_id,
    workspace_id: row.workspace_id,
    idempotency_key: row.idempotency_key,
    provider: row.provider,
    model: row.model,
    kind: row.kind,
    state: row.state,
    attempt: row.attempt,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    version: Number(row.version),
    requestFingerprint: row.request_fingerprint,
    request: row.request,
    deadlineAt: row.deadline_at ? row.deadline_at.getTime() : null,
    providerReference: row.provider_reference,
    external_job_id: row.external_job_id,
    result: row.result,
    error: row.error,
    persistedOutput: row.persisted_output,
    completed_at: row.completed_at?.toISOString() ?? null,
    submissionLeaseToken: row.submission_lease_token,
    submissionLeasedUntil: row.submission_leased_until ? row.submission_leased_until.getTime() : null,
    resultLeaseToken: row.result_lease_token,
    resultLeaseFence: String(row.result_lease_fence),
    resultLeasedUntil: row.result_leased_until ? row.result_leased_until.getTime() : null
  };
}

function queueRow(row) {
  return {
    id: row.id,
    uniqueKey: row.unique_key,
    payload: row.payload,
    state: row.state,
    attempt: row.attempt,
    availableAt: row.available_at.getTime(),
    leaseOwner: row.lease_owner,
    leaseToken: String(row.lease_token),
    leasedUntil: row.leased_until?.getTime() ?? null,
    lastError: row.last_error,
    completedAt: row.completed_at?.getTime() ?? null,
    deadLetteredAt: row.dead_lettered_at?.getTime() ?? null
  };
}

function receiptRow(row) {
  return {
    asset_id: row.asset_id,
    object_key: row.object_key,
    sha256: row.sha256,
    mime_type: row.mime_type,
    byte_size: Number(row.byte_size),
    access: row.access,
    ...(row.metadata && Object.keys(row.metadata).length > 0 ? { metadata: row.metadata } : {})
  };
}

function sameReceipt(row, receipt) {
  return row.asset_id === receipt.asset_id && row.object_key === receipt.object_key &&
    row.sha256 === receipt.sha256 && row.mime_type === receipt.mime_type &&
    Number(row.byte_size) === receipt.byte_size && row.access === "private" &&
    stableFingerprint(row.metadata ?? {}) === stableFingerprint(receipt.metadata ?? {});
}

function validateReceipt(receipt) {
  if (typeof receipt?.asset_id !== "string" || receipt.asset_id === "" ||
      typeof receipt?.object_key !== "string" || receipt.object_key === "" ||
      receipt.object_key.includes("://") || /[?#]/.test(receipt.object_key) ||
      typeof receipt?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt.sha256) ||
      typeof receipt?.mime_type !== "string" || !/^[a-z]+\/[a-z0-9.+-]+$/i.test(receipt.mime_type) ||
      !Number.isInteger(receipt?.byte_size) || receipt.byte_size <= 0 || receipt.access !== "private" ||
      !isSafeReceiptMetadata(receipt.metadata)) {
    throw new TypeError("private object receipt is invalid");
  }
}

function isSafeReceiptMetadata(value) {
  if (value === undefined) return true;
  const safe = sanitize(value);
  if (!safe || typeof safe !== "object" || Array.isArray(safe)) return false;
  try { return JSON.stringify(safe).length <= 8192 && JSON.stringify(safe) === JSON.stringify(value); } catch { return false; }
}

function hasVerifiedMediaMetadata(value) {
  const probe = value?.probe;
  return value?.validation === "ffprobe+decode" && probe && typeof probe === "object" &&
    Number.isInteger(probe.width) && probe.width > 0 &&
    Number.isInteger(probe.height) && probe.height > 0 &&
    typeof probe.codec === "string" && probe.codec.length > 0 && probe.codec.length <= 64 &&
    typeof probe.format === "string" && probe.format.length > 0 && probe.format.length <= 64;
}

async function bestEffort(promise) {
  try {
    await promise;
  } catch {
    // PostgreSQL is authoritative; readiness will expose the Redis failure.
  }
}

async function bounded(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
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

function positiveMillis(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be positive`);
  return value;
}

function jobIdFromReceiptKey(key) {
  return typeof key === "string" && key.startsWith("provider-result:") ? key.slice("provider-result:".length) : null;
}

function persistableRequest(request) {
  const result = {};
  for (const field of [
    "request_id", "workspace_id", "idempotency_key", "provider", "model", "kind",
    "prompt", "duration_seconds", "seconds", "num_frames", "frame_rate", "operation"
  ]) {
    if (["string", "number", "boolean"].includes(typeof request[field])) result[field] = request[field];
  }
  if (Array.isArray(request.messages)) {
    result.messages = request.messages.slice(0, 16).map((message) => projectScalars(message, ["role", "content"]));
  }
  if (Array.isArray(request.inputs)) {
    result.inputs = request.inputs.slice(0, 2).map((input) => projectScalars(input, ["asset_id", "role", "mime_type"]));
  }
  if (request.options && typeof request.options === "object") {
    result.options = projectScalars(request.options, ["fps", "seed"]);
  }
  return result;
}

function persistableProviderReference(reference) {
  const result = projectScalars(reference, ["externalJobId", "taskId", "videoId"]);
  if (reference?.structuredResult && typeof reference.structuredResult === "object" && !Array.isArray(reference.structuredResult)) {
    result.structuredResult = JSON.parse(JSON.stringify(reference.structuredResult));
  }
  return result;
}

function projectScalars(value, fields) {
  const result = {};
  for (const field of fields) {
    if (["string", "number", "boolean"].includes(typeof value?.[field])) result[field] = value[field];
  }
  return result;
}

async function enqueueJobRow(client, jobId, idFactory, maxAttempts) {
  const id = `message_${idFactory()}`;
  const inserted = await client.query(`
    INSERT INTO worker_queue_messages(id, unique_key, payload, state, max_attempts)
    VALUES ($1, $2, $3::jsonb, 'available', $4)
    ON CONFLICT (unique_key) DO NOTHING RETURNING *
  `, [id, `job:${jobId}`, JSON.stringify({ kind: "provider.job", jobId }), maxAttempts]);
  if (inserted.rowCount === 1) return { created: true, row: inserted.rows[0] };
  const existing = await client.query(
    "SELECT * FROM worker_queue_messages WHERE unique_key = $1",
    [`job:${jobId}`]
  );
  return { created: false, row: existing.rows[0] };
}

async function lockValidQueueLease(client, { messageId, leaseToken }) {
  if (typeof messageId !== "string" || typeof leaseToken !== "string") return false;
  const result = await client.query(`
    SELECT 1 FROM worker_queue_messages
    WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint
      AND leased_until > now()
    FOR UPDATE
  `, [messageId, leaseToken]);
  return result.rowCount === 1;
}

async function acknowledgeLockedMessage(client, { messageId, leaseToken, eventId = null }) {
  const acknowledged = await client.query(`
    UPDATE worker_queue_messages SET state = 'completed', completed_at = now(),
      lease_owner = NULL, leased_until = NULL, updated_at = now()
    WHERE id = $1 AND state = 'leased' AND lease_token = $2::bigint
      AND leased_until > now()
    RETURNING 1
  `, [messageId, leaseToken]);
  if (acknowledged.rowCount !== 1) return false;
  if (eventId !== null) {
    const inbox = await client.query(`
      UPDATE worker_webhook_inbox SET state = 'processed', processed_at = now(), updated_at = now()
      WHERE event_id = $1 AND message_id = $2 AND state = 'accepted'
      RETURNING 1
    `, [eventId, messageId]);
    if (inbox.rowCount !== 1) return false;
  }
  return true;
}

function projectQueuePayload(payload) {
  if (payload?.kind === "provider.job") {
    if (typeof payload.jobId !== "string" || payload.jobId.trim() === "") {
      throw new TypeError("provider.job payload requires jobId");
    }
    return { kind: "provider.job", jobId: payload.jobId };
  }
  if (payload?.kind === "provider.webhook") {
    return { kind: "provider.webhook", event: projectWebhookEvent(payload.event) };
  }
  throw new TypeError("queue payload kind is unsupported");
}

function projectWebhookEvent(event) {
  const allowedStates = new Set([
    "queued", "in_progress", "completed", "succeeded", "failed", "cancelled", "expired"
  ]);
  for (const field of ["eventId", "externalJobId", "videoId"]) {
    if (typeof event?.[field] !== "string" || event[field].trim() === "") {
      throw new TypeError(`webhook event ${field} is required`);
    }
  }
  if (!allowedStates.has(event.state)) throw new TypeError("webhook event state is unsupported");
  return {
    ...(typeof event.provider === "string" && event.provider.trim() !== ""
      ? { provider: event.provider.trim() }
      : {}),
    eventId: event.eventId.trim(),
    externalJobId: event.externalJobId.trim(),
    videoId: event.videoId.trim(),
    state: event.state,
    ...(typeof event.nonce === "string" && event.nonce.trim() !== "" ? { nonce: event.nonce.trim() } : {}),
    ...(Number.isFinite(event.timestamp) ? { timestamp: event.timestamp } : {}),
    ...(event.state === "failed" ? {
      error: {
        message: typeof event.error?.message === "string"
          ? event.error.message.slice(0, 500)
          : "Provider operation failed",
        retryable: event.error?.retryable === true
      }
    } : {})
  };
}
