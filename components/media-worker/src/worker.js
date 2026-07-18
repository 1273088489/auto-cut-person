import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { exponentialBackoff } from "./backoff.js";
import {
  WorkerError,
  classifyFailure,
  downloadFailure,
  providerReportedFailure
} from "./errors.js";
import { assertProvider } from "./provider.js";

const ACTIVE = ["queued", "in_progress"];
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "expired"]);

export class MediaWorker {
  constructor({
    provider,
    jobs,
    queue,
    webhookInbox,
    downloader,
    objectStore,
    clock = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    idFactory = () => randomUUID(),
    poll = {},
    output = {}
  }) {
    this.provider = assertProvider(provider);
    this.jobs = jobs;
    this.queue = queue;
    this.webhookInbox = webhookInbox;
    this.downloader = downloader;
    this.objectStore = objectStore;
    this.clock = clock;
    this.sleep = sleep;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.idFactory = idFactory;
    this.poll = {
      initialMs: 1000,
      maxMs: 30_000,
      multiplier: 2,
      jitter: 0.2,
      timeoutMs: 15 * 60_000,
      maxAttempts: 8,
      resultLeaseMs: 60_000,
      random: Math.random,
      ...poll
    };
    this.output = {
      maxBytes: 256 * 1024 * 1024,
      ...output
    };
  }

  async submit(request) {
    validateRequest(request);
    let stored;
    try {
      stored = this.jobs.createOrGet(request);
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_CONFLICT") {
        throw new WorkerError("INVALID_REQUEST", error.message);
      }
      throw error;
    }
    if (!stored.created) return this.jobs.publicJob(stored.job.job_id);

    const deadline = this.clock() + this.poll.timeoutMs;
    this.jobs.update(stored.job.job_id, { deadlineAt: deadline });
    try {
      const providerReference = await this.#withinDeadline(
        () => this.provider.submit(request),
        deadline,
        "submit"
      );
      const attached = this.jobs.attachProviderReference(stored.job.job_id, providerReference);
      if (attached.conflict) {
        this.#fail(stored.job.job_id, new WorkerError(
          "OUTPUT_VALIDATION_FAILED",
          "Provider returned a duplicate external job reference"
        ));
      }
      return this.jobs.publicJob(stored.job.job_id);
    } catch (error) {
      this.#fail(stored.job.job_id, classifyFailure(error, { stage: "submit" }));
      return this.jobs.publicJob(stored.job.job_id);
    }
  }

  async run(jobId) {
    let job = this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) return this.jobs.publicJob(jobId);
    if (!job.providerReference) {
      this.#fail(jobId, new WorkerError("INTERNAL_ERROR", "Job has no provider reference"));
      return this.jobs.publicJob(jobId);
    }

    const deadline = job.deadlineAt ?? Date.parse(job.created_at) + this.poll.timeoutMs;
    let pollAttempt = 0;
    let pollFailureAttempt = 0;
    let resultFailureAttempt = 0;
    while (true) {
      job = this.#requiredJob(jobId);
      if (TERMINAL.has(job.state)) return this.jobs.publicJob(jobId);
      if (this.clock() >= deadline) return this.#expire(jobId);

      let status;
      try {
        status = await this.#withinDeadline(
          () => this.provider.status(job.providerReference),
          deadline,
          "poll"
        );
      } catch (error) {
        const classified = classifyFailure(error, { stage: "poll" });
        const terminal = await this.#retryOrFinish(jobId, classified, pollFailureAttempt++, deadline);
        if (terminal) return terminal;
        continue;
      }

      pollFailureAttempt = 0;
      if (status.state === "failed") return this.#fail(jobId, providerReportedFailure(status.error));
      if (status.state === "cancelled") return this.#transition(jobId, "cancelled", { completed_at: this.#nowIso() });
      if (status.state === "expired") return this.#expire(jobId);
      if (status.state === "completed" || status.state === "succeeded") {
        try {
          return await this.#persistResult(jobId, job.providerReference, deadline);
        } catch (error) {
          const classified = error instanceof WorkerError ? error : downloadFailure(error);
          if (isResultContention(classified)) {
            const delayed = await this.#delay(pollAttempt++, deadline);
            if (!delayed) return this.#expire(jobId);
            continue;
          }
          const terminal = await this.#retryOrFinish(jobId, classified, resultFailureAttempt++, deadline);
          if (terminal) return terminal;
          continue;
        }
      }
      if (status.state === "in_progress") this.#transition(jobId, "in_progress");
      const delayed = await this.#delay(pollAttempt++, deadline);
      if (!delayed) return this.#expire(jobId);
    }
  }

  async cancel(jobId) {
    const job = this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) {
      throw new WorkerError("JOB_NOT_CANCELLABLE", "Job is already terminal");
    }
    if (!job.providerReference) throw new WorkerError("JOB_NOT_CANCELLABLE", "Job has not been submitted");
    try {
      await this.#withinDeadline(
        () => this.provider.cancel(job.providerReference),
        this.clock() + Math.min(this.poll.timeoutMs, 30_000),
        "cancel"
      );
      return this.#transition(jobId, "cancelled", { completed_at: this.#nowIso() });
    } catch (error) {
      throw classifyFailure(error, { stage: "cancel" });
    }
  }

  async handleWebhook(rawBody, headers) {
    const event = await this.provider.verifyWebhook(rawBody, headers);
    if (!this.queue || !this.webhookInbox) {
      throw new WorkerError("INTERNAL_ERROR", "Webhook queue and inbox are required");
    }
    return this.webhookInbox.acceptAndEnqueue(event, this.queue);
  }

  async processNextWebhook({ owner, leaseMs = 30_000 } = {}) {
    const message = this.queue.lease({ owner, leaseMs });
    if (!message) return null;
    const event = message.payload;
    let job = this.jobs.findByExternalId(event.externalJobId);
    if (message.state === "dead_letter") {
      const failure = new WorkerError("PROVIDER_UNAVAILABLE", "Webhook queue lease expired at retry limit", {
        retryable: true,
        details: { stage: "webhook_queue" }
      });
      if (job && !TERMINAL.has(job.state)) this.#fail(job.job_id, failure);
      this.webhookInbox.markDeadLetter(event.eventId, message.id, failure);
      return {
        retryScheduled: false,
        deadLettered: true,
        job: job ? this.jobs.publicJob(job.job_id) : null,
        error: failure.toContract()
      };
    }
    try {
      if (!job) {
        throw new WorkerError("JOB_NOT_FOUND", "Webhook references an unknown provider job");
      }
      if (TERMINAL.has(job.state)) {
        this.#completeWebhook(event.eventId, message);
        return { ignored: true, job: this.jobs.publicJob(job.job_id) };
      }
      const deadline = job.deadlineAt ?? Date.parse(job.created_at) + this.poll.timeoutMs;
      if (this.clock() >= deadline) {
        this.#expire(job.job_id);
      } else if (event.state === "failed") {
        this.#fail(job.job_id, providerReportedFailure(event.error));
      } else if (event.state === "cancelled") {
        this.#transition(job.job_id, "cancelled", { completed_at: this.#nowIso() });
      } else if (event.state === "completed" || event.state === "succeeded") {
        await this.#persistResult(
          job.job_id,
          { ...job.providerReference, videoId: event.videoId },
          deadline
        );
      } else if (event.state === "in_progress") {
        this.#transition(job.job_id, "in_progress");
      }
      this.#completeWebhook(event.eventId, message);
      return { job: this.jobs.publicJob(job.job_id) };
    } catch (error) {
      const classified = error instanceof WorkerError ? error : classifyFailure(error, { stage: "webhook" });
      if (isResultContention(classified)) {
        const deferred = this.queue.defer(message.id, message.leaseToken, {
          delayMs: Math.max(1, classified.details.retry_after_ms ?? this.poll.initialMs)
        });
        if (!deferred) {
          throw new WorkerError("INTERNAL_ERROR", "Webhook queue lease was lost", {
            retryable: true,
            details: { stage: "webhook_queue" },
            cause: classified
          });
        }
        return { retryScheduled: true, deadLettered: false, error: classified.toContract() };
      }
      const released = this.queue.release(message.id, message.leaseToken, {
        retryable: classified.retryable,
        error: classified
      });
      if (!released.released) {
        throw new WorkerError("INTERNAL_ERROR", "Webhook queue lease was lost", {
          retryable: true,
          details: { stage: "webhook_queue" },
          cause: classified
        });
      }
      if (released.deadLettered && job) this.#fail(job.job_id, classified);
      return {
        retryScheduled: !released.deadLettered,
        deadLettered: released.deadLettered,
        error: classified.toContract()
      };
    }
  }

  async #retryOrFinish(jobId, error, attempt, deadline) {
    if (!error.retryable || attempt + 1 >= this.poll.maxAttempts) return this.#fail(jobId, error);
    const delayed = await this.#delay(attempt, deadline);
    return delayed ? null : this.#expire(jobId);
  }

  async #delay(attempt, deadline) {
    const delay = Math.min(
      exponentialBackoff(attempt, this.poll),
      Math.max(0, deadline - this.clock())
    );
    if (delay <= 0) return false;
    try {
      await this.#withinDeadline(() => this.sleep(delay), deadline, "poll_delay");
      return this.clock() < deadline;
    } catch (error) {
      if (error instanceof WorkerError && error.code === "PROVIDER_TIMEOUT") return false;
      throw error;
    }
  }

  async #persistResult(jobId, reference, deadline) {
    let job = this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) return this.jobs.publicJob(jobId);
    if (job.state === "queued") {
      this.#transition(jobId, "in_progress");
      job = this.#requiredJob(jobId);
    }
    const token = this.idFactory();
    const remaining = deadline - this.clock();
    if (remaining <= 0) throw this.#timeout("result");
    if (!this.jobs.claimResult(jobId, {
      token,
      leaseMs: Math.max(1, Math.min(this.poll.resultLeaseMs, remaining)),
      now: this.clock()
    })) {
      const current = this.#requiredJob(jobId);
      if (TERMINAL.has(current.state)) return this.jobs.publicJob(jobId);
      throw new WorkerError("PROVIDER_UNAVAILABLE", "Provider result is already being persisted", {
        retryable: true,
        details: {
          stage: "result_persistence",
          retry_after_ms: Math.max(1, (current.resultLeasedUntil ?? this.clock()) - this.clock())
        }
      });
    }

    let completed = false;
    try {
      const idempotencyKey = `provider-result:${jobId}`;
      let stored = null;
      if (typeof this.objectStore.getByIdempotencyKey === "function") {
        stored = await this.#withinDeadline(
          (signal) => this.objectStore.getByIdempotencyKey({
            workspaceId: job.workspace_id,
            idempotencyKey,
            signal
          }),
          deadline,
          "object_receipt"
        );
      }
      if (!stored) {
        const result = await this.#withinDeadline(
          (signal) => this.provider.result(reference, { signal }),
          deadline,
          "result"
        );
        assertSafeProviderUrl(result.temporaryUrl);
        let downloaded;
        try {
          downloaded = await this.#withinDeadline(
            (signal) => this.downloader.download(result.temporaryUrl, {
              signal,
              maxBytes: this.output.maxBytes
            }),
            deadline,
            "output_download"
          );
        } catch (error) {
          if (error instanceof WorkerError) throw error;
          throw downloadFailure(error);
        }
        const validated = validateDownloadedOutput(job.kind, result, downloaded, this.output);
        try {
          stored = await this.#withinDeadline(
            (signal) => this.objectStore.putPrivate({
              workspaceId: job.workspace_id,
              body: validated.body,
              contentType: validated.contentType,
              metadata: result.metadata,
              idempotencyKey,
              signal
            }),
            deadline,
            "object_store"
          );
        } catch (error) {
          if (error instanceof WorkerError) throw error;
          throw downloadFailure(error);
        }
      }
      validatePersistedOutput(job.kind, stored, this.output);
      const updated = this.jobs.completeResult(jobId, token, {
        state: "succeeded",
        completed_at: this.#nowIso(),
        result: {
          kind: job.kind,
          assets: [{
            asset_id: stored.asset_id,
            mime_type: stored.mime_type,
            byte_size: stored.byte_size
          }]
        },
        persistedOutput: {
          objectKey: stored.object_key,
          sha256: stored.sha256,
          access: stored.access
        }
      }, { now: this.clock() });
      if (!updated.updated) {
        const current = this.#requiredJob(jobId);
        if (TERMINAL.has(current.state)) return this.jobs.publicJob(jobId);
        if (this.clock() >= deadline) throw this.#timeout("result_persistence");
        throw new WorkerError("PROVIDER_UNAVAILABLE", "Result persistence lease was lost", {
          retryable: true,
          details: { stage: "result_persistence" }
        });
      }
      completed = true;
      return this.jobs.publicJob(jobId);
    } finally {
      if (!completed) this.jobs.releaseResult(jobId, token);
    }
  }

  #completeWebhook(eventId, message) {
    if (!this.webhookInbox.completeAndAck(eventId, this.queue, message.id, message.leaseToken)) {
      throw new WorkerError("INTERNAL_ERROR", "Webhook queue lease was lost before acknowledgement", {
        retryable: true,
        details: { stage: "webhook_queue" }
      });
    }
  }

  async #withinDeadline(operation, deadline, stage) {
    const remaining = deadline - this.clock();
    if (remaining <= 0) throw this.#timeout(stage);
    let timer;
    const controller = new AbortController();
    try {
      return await Promise.race([
        Promise.resolve().then(() => operation(controller.signal)),
        new Promise((_, reject) => {
          timer = this.setTimer(() => {
            controller.abort();
            reject(this.#timeout(stage));
          }, remaining);
        })
      ]);
    } finally {
      if (timer !== undefined) this.clearTimer(timer);
    }
  }

  #timeout(stage) {
    return new WorkerError("PROVIDER_TIMEOUT", "Worker operation deadline elapsed", {
      retryable: true,
      details: { stage }
    });
  }

  #expire(jobId) {
    return this.#transition(jobId, "expired", {
      completed_at: this.#nowIso(),
      error: new WorkerError("PROVIDER_TIMEOUT", "Provider polling deadline elapsed", {
        retryable: true,
        details: { stage: "poll" }
      }).toContract()
    });
  }

  #fail(jobId, error) {
    return this.#transition(jobId, "failed", {
      completed_at: this.#nowIso(),
      error: error.toContract()
    });
  }

  #transition(jobId, state, changes = {}) {
    const current = this.#requiredJob(jobId);
    if (TERMINAL.has(current.state)) return this.jobs.publicJob(jobId);
    const result = this.jobs.compareAndSet(jobId, {
      expectedStates: ACTIVE,
      expectedVersion: current.version,
      changes: { ...changes, state }
    });
    return this.jobs.publicJob(result.job?.job_id ?? jobId);
  }

  #requiredJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new WorkerError("JOB_NOT_FOUND", "Job does not exist");
    return job;
  }

  #nowIso() {
    return new Date(this.clock()).toISOString();
  }
}

function validateDownloadedOutput(kind, result, downloaded, { maxBytes }) {
  const body = downloaded?.body;
  if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output body must be bytes");
  }
  const bytes = Buffer.from(body);
  if (bytes.byteLength === 0) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output body is empty");
  }
  if (bytes.byteLength > maxBytes) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output exceeds the configured size limit");
  }
  const providerType = normalizeMimeType(result?.mimeType);
  const downloadedType = normalizeMimeType(downloaded?.contentType);
  const contentType = providerType || downloadedType;
  if (!contentType || (kind === "video" && !contentType.startsWith("video/")) ||
      (kind === "image" && !contentType.startsWith("image/"))) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output media type is invalid");
  }
  if (downloadedType && downloadedType !== "application/octet-stream" &&
      providerType && downloadedType !== providerType) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output media type does not match the download");
  }
  return { body: bytes, contentType };
}

function validatePersistedOutput(kind, stored, { maxBytes }) {
  const contentType = normalizeMimeType(stored?.mime_type);
  if (typeof stored?.asset_id !== "string" || stored.asset_id.length === 0 ||
      typeof stored?.object_key !== "string" || stored.object_key.length === 0 ||
      typeof stored?.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(stored.sha256) ||
      stored?.access !== "private") {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Persisted provider output receipt is incomplete");
  }
  if (!Number.isInteger(stored.byte_size) || stored.byte_size <= 0 || stored.byte_size > maxBytes) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Persisted provider output size is invalid");
  }
  if (!contentType || (kind === "video" && !contentType.startsWith("video/")) ||
      (kind === "image" && !contentType.startsWith("image/"))) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Persisted provider output media type is invalid");
  }
}

function normalizeMimeType(value) {
  return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
}

function isResultContention(error) {
  return error instanceof WorkerError &&
    error.code === "PROVIDER_UNAVAILABLE" &&
    error.details.stage === "result_persistence" &&
    Number.isFinite(error.details.retry_after_ms);
}

function validateRequest(request) {
  for (const field of ["request_id", "workspace_id", "idempotency_key", "provider", "model", "kind"]) {
    if (typeof request?.[field] !== "string" || request[field].trim() === "") {
      throw new WorkerError("INVALID_REQUEST", `${field} is required`);
    }
  }
  if (request.idempotency_key.length < 8) {
    throw new WorkerError("INVALID_REQUEST", "idempotency_key must have at least 8 characters");
  }
}

export function assertSafeProviderUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL is invalid", { cause: error });
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || url.username || url.password || !host) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL must be credential-free HTTPS");
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || isNonPublicIp(host)) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL points to a non-public host");
  }
  return value;
}

function isNonPublicIp(host) {
  const version = isIP(host);
  if (version === 4) {
    const value = ipv4ToInteger(host);
    return [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4]
    ].some(([network, prefix]) => inIpv4Cidr(value, ipv4ToInteger(network), prefix));
  }
  if (version === 6) {
    const normalized = host.toLowerCase();
    return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") ||
      normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
      normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("ff") ||
      normalized.startsWith("2001:db8:") || normalized.startsWith("::ffff:");
  }
  return false;
}

function ipv4ToInteger(host) {
  return host.split(".").reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function inIpv4Cidr(value, network, prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (network & mask);
}
