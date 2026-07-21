import { randomUUID } from "node:crypto";
import { exponentialBackoff } from "./backoff.js";
import {
  WorkerError,
  classifyFailure,
  downloadFailure,
  providerReportedFailure
} from "./errors.js";
import { assertProvider } from "./provider.js";
import { ProviderRegistry } from "./provider-registry.js";
import { assertPublicProviderUrl } from "./transports.js";

const ACTIVE = ["queued", "in_progress"];
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "expired"]);
const PROVIDER_EVENT_STATES = new Set([
  "queued", "in_progress", "completed", "succeeded", "failed", "cancelled", "expired"
]);

export class MediaWorker {
  constructor({
    provider,
    providerRegistry = null,
    providerId = null,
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
    this.providerRegistry = providerRegistry === null ? null : (providerRegistry instanceof ProviderRegistry ? providerRegistry : new ProviderRegistry({ providers: providerRegistry.providers ?? providerRegistry }));
    this.providerId = typeof providerId === "string" && providerId.trim() !== "" ? providerId.trim() : null;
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
      initialMs: 5_000,
      maxMs: 30_000,
      multiplier: 2,
      jitter: 0.2,
      timeoutMs: 90 * 60_000,
      maxAttempts: 8,
      resultLeaseMs: 60_000,
      submissionLeaseMs: 60_000,
      random: Math.random,
      ...poll
    };
    this.output = {
      maxBytes: 256 * 1024 * 1024,
      requireMediaValidation: true,
      mediaValidator: null,
      ...output
    };
  }

  async submit(request, { signal = null, deadlineAt = null } = {}) {
    validateRequest(request);
    // Reject an undeclared capability before reserving a durable execution.
    this.#providerForRequest(request);
    if (signal?.aborted) throw this.#aborted("submit");
    let stored;
    try {
      stored = await this.jobs.createOrGet(request);
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_CONFLICT") {
        throw new WorkerError("INVALID_REQUEST", error.message);
      }
      throw error;
    }
    const deadline = deadlineAt ?? this.clock() + this.poll.timeoutMs;
    if (!Number.isFinite(deadline) || deadline <= this.clock()) {
      throw new WorkerError("PROVIDER_TIMEOUT", "Worker submission deadline elapsed", {
        retryable: true,
        details: { stage: "submit" }
      });
    }
    if (typeof this.jobs.ensureDeadline === "function") {
      const deadlineJob = await this.jobs.ensureDeadline(stored.job.job_id, deadline);
      if (deadlineJob?.deadlineAt) stored.job.deadlineAt = deadlineJob.deadlineAt;
    } else if (stored.created) {
      await this.jobs.update(stored.job.job_id, { deadlineAt: deadline });
    }
    const effectiveDeadline = stored.job.deadlineAt ?? deadline;
    const submissionToken = this.idFactory();
    if (typeof this.jobs.claimSubmission === "function") {
      const claimed = await this.jobs.claimSubmission(stored.job.job_id, {
        token: submissionToken,
        leaseMs: Math.max(1, Math.min(this.poll.submissionLeaseMs, effectiveDeadline - this.clock()))
      });
      if (!claimed) return await this.jobs.publicJob(stored.job.job_id);
    } else if (!stored.created) {
      return await this.jobs.publicJob(stored.job.job_id);
    }
    const submissionLeaseMs = Math.max(
      1,
      Math.min(this.poll.submissionLeaseMs, effectiveDeadline - this.clock())
    );
    let providerAccepted = false;
    try {
      const providerReference = await this.#withinDeadline(
        (signal) => this.#withSubmissionLease(
          stored.job.job_id,
          submissionToken,
          submissionLeaseMs,
          signal,
          (providerSignal) => this.#providerForRequest(request).submit(request, {
            requestId: request.request_id,
            idempotencyKey: request.idempotency_key,
            signal: providerSignal
          })
        ),
        effectiveDeadline,
        "submit",
        signal
      );
      providerAccepted = true;
      const attached = await this.jobs.attachProviderReference(stored.job.job_id, providerReference, {
        submissionToken,
        enqueueWork: Boolean(this.queue && typeof this.jobs.transitionAndAcknowledge === "function")
      });
      if (attached.conflict) {
        throw new WorkerError(
          "OUTPUT_VALIDATION_FAILED",
          "Provider returned a duplicate external job reference"
        );
      }
      if (this.queue && typeof this.jobs.transitionAndAcknowledge === "function" && !attached.enqueued) {
        await this.queue.enqueueUnique(`job:${stored.job.job_id}`, providerJobMessage(stored.job.job_id));
      }
      return await this.jobs.publicJob(stored.job.job_id);
    } catch (error) {
      if (providerAccepted) {
        try { await this.jobs.releaseSubmission?.(stored.job.job_id, submissionToken); } catch {}
        throw new WorkerError("PROVIDER_UNAVAILABLE", "Provider handoff could not be committed", {
          retryable: true,
          details: { stage: "submit_commit" },
          cause: error
        });
      }
      const classified = classifyFailure(error, { stage: "submit" });
      if (classified.retryable) {
        try { await this.jobs.releaseSubmission?.(stored.job.job_id, submissionToken); } catch {}
        throw classified;
      }
      if (typeof this.jobs.failSubmission === "function") {
        await this.jobs.failSubmission(stored.job.job_id, submissionToken, {
          completed_at: this.#nowIso(),
          error: classified.toContract()
        });
      } else {
        await this.#fail(stored.job.job_id, classified);
      }
      return await this.jobs.publicJob(stored.job.job_id);
    }
  }

  async get(jobId) {
    await this.#requiredJob(jobId);
    return await this.jobs.publicJob(jobId);
  }

  // This is a trusted Control Plane handoff, not a public job projection.
  // It exposes only the receipt facts that were committed after validation.
  async getControlPlaneCompletion(jobId) {
    const job = await this.#requiredJob(jobId);
    if (job.state !== "succeeded" || !job.persistedOutput || !job.result) return null;
    const asset = Array.isArray(job.result.assets) ? job.result.assets[0] : null;
    if (!asset || typeof asset.mime_type !== "string" || !Number.isInteger(asset.byte_size)) return null;
    return {
      result: structuredClone(job.result),
      receipt: {
        object_key: job.persistedOutput.objectKey,
        sha256: job.persistedOutput.sha256,
        mime_type: asset.mime_type,
        byte_size: asset.byte_size,
        access: job.persistedOutput.access
      }
    };
  }

  async run(jobId, { message = null, signal = null } = {}) {
    const leaseContext = message ? queueLeaseContext(message) : null;
    let job = await this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) {
      if (leaseContext) await this.#acknowledgeTerminal(jobId, leaseContext);
      return await this.jobs.publicJob(jobId);
    }
    if (!job.providerReference) {
      await this.#fail(jobId, new WorkerError("INTERNAL_ERROR", "Job has no provider reference"), leaseContext);
      return await this.jobs.publicJob(jobId);
    }

    const deadline = job.deadlineAt ?? Date.parse(job.created_at) + this.poll.timeoutMs;
    let pollAttempt = 0;
    let pollFailureAttempt = 0;
    let resultFailureAttempt = 0;
    while (true) {
      if (signal?.aborted) throw this.#aborted("poll");
      job = await this.#requiredJob(jobId);
      if (TERMINAL.has(job.state)) {
        if (leaseContext) await this.#acknowledgeTerminal(jobId, leaseContext);
        return await this.jobs.publicJob(jobId);
      }
      if (this.clock() >= deadline) return await this.#expire(jobId, leaseContext);

      let status;
      try {
        status = await this.#withinDeadline(
          (operationSignal) => this.#providerForJob(job).status(job.providerReference, { signal: operationSignal }),
          deadline,
          "poll",
          signal
        );
        assertProviderState(status?.state, "poll");
      } catch (error) {
        if (signal?.aborted) throw this.#aborted("poll");
        const classified = classifyFailure(error, { stage: "poll" });
        const terminal = await this.#retryOrFinish(jobId, classified, pollFailureAttempt++, deadline, leaseContext);
        if (terminal) return terminal;
        continue;
      }

      pollFailureAttempt = 0;
      if (status.state === "failed") return await this.#fail(jobId, providerReportedFailure(status.error), leaseContext);
      if (status.state === "cancelled") return await this.#transition(jobId, "cancelled", { completed_at: this.#nowIso() }, leaseContext);
      if (status.state === "expired") return await this.#expire(jobId, leaseContext);
      if (status.state === "completed" || status.state === "succeeded") {
        try {
          return await this.#persistResult(jobId, job.providerReference, deadline, leaseContext, signal);
        } catch (error) {
          if (signal?.aborted) throw this.#aborted("result");
          const classified = error instanceof WorkerError ? error : downloadFailure(error);
          if (isResultContention(classified)) {
            const delayed = await this.#delay(pollAttempt++, deadline);
            if (!delayed) return this.#expire(jobId, leaseContext);
            continue;
          }
          const terminal = await this.#retryOrFinish(jobId, classified, resultFailureAttempt++, deadline, leaseContext);
          if (terminal) return terminal;
          continue;
        }
      }
      if (status.state === "in_progress") await this.#transition(jobId, "in_progress");
      const delayed = await this.#delay(pollAttempt++, deadline);
      if (!delayed) return this.#expire(jobId, leaseContext);
    }
  }

  async cancel(jobId) {
    const job = await this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) {
      throw new WorkerError("JOB_NOT_CANCELLABLE", "Job is already terminal");
    }
    if (!job.providerReference) throw new WorkerError("JOB_NOT_CANCELLABLE", "Job has not been submitted");
    try {
      const result = await this.#withinDeadline(
        (signal) => this.#providerForJob(job).cancel(job.providerReference, { signal }),
        this.clock() + Math.min(this.poll.timeoutMs, 30_000),
        "cancel"
      );
      assertCancellationState(result?.state);
      if (result.state !== "cancelled") {
        throw new WorkerError("JOB_NOT_CANCELLABLE", "Provider did not confirm cancellation");
      }
      return await this.#transition(jobId, "cancelled", { completed_at: this.#nowIso() });
    } catch (error) {
      throw classifyFailure(error, { stage: "cancel" });
    }
  }

  async handleWebhook(rawBody, headers) {
    const event = projectProviderEvent(await this.provider.verifyWebhook(rawBody, headers));
    if (!this.queue || !this.webhookInbox) {
      throw new WorkerError("INTERNAL_ERROR", "Webhook queue and inbox are required");
    }
    return await this.webhookInbox.acceptAndEnqueue(event, this.queue);
  }

  async processNextWebhook({ owner, leaseMs = 30_000 } = {}) {
    const message = await this.queue.lease({ owner, leaseMs });
    if (!message) return null;
    return await this.processWebhookMessage(message);
  }

  async processWebhookMessage(message, { signal = null } = {}) {
    if (signal?.aborted) throw this.#aborted("webhook");
    const event = webhookEventFromMessage(message.payload);
    let job = await this.jobs.findByExternalId(event.externalJobId, event.provider ?? this.providerId);
    if (message.state === "dead_letter") {
      const failure = new WorkerError("PROVIDER_UNAVAILABLE", "Webhook queue lease expired at retry limit", {
        retryable: true,
        details: { stage: "webhook_queue" }
      });
      if (job && !TERMINAL.has(job.state)) await this.#fail(job.job_id, failure);
      await this.webhookInbox.markDeadLetter(event.eventId, message.id, failure);
      return {
        retryScheduled: false,
        deadLettered: true,
        job: job ? await this.jobs.publicJob(job.job_id) : null,
        error: failure.toContract()
      };
    }
    const leaseContext = queueLeaseContext(message, event.eventId);
    try {
      if (!job) {
        throw new WorkerError("JOB_NOT_FOUND", "Webhook references an unknown provider job");
      }
      if (TERMINAL.has(job.state)) {
        await this.#completeWebhook(event.eventId, message);
        return { ignored: true, job: await this.jobs.publicJob(job.job_id) };
      }
      const deadline = job.deadlineAt ?? Date.parse(job.created_at) + this.poll.timeoutMs;
      if (this.clock() >= deadline) {
        await this.#expire(job.job_id, leaseContext);
      } else if (event.state === "failed") {
        await this.#fail(job.job_id, providerReportedFailure(event.error), leaseContext);
      } else if (event.state === "cancelled") {
        await this.#transition(job.job_id, "cancelled", { completed_at: this.#nowIso() }, leaseContext);
      } else if (event.state === "expired") {
        await this.#expire(job.job_id, leaseContext);
      } else if (event.state === "completed" || event.state === "succeeded") {
        await this.#persistResult(
          job.job_id,
          { ...job.providerReference, videoId: event.videoId },
          deadline,
          leaseContext,
          signal
        );
      } else if (event.state === "in_progress") {
        await this.#transition(job.job_id, "in_progress", {}, leaseContext);
      }
      if (!leaseContext.acknowledged) await this.#completeWebhook(event.eventId, message);
      return { job: await this.jobs.publicJob(job.job_id) };
    } catch (error) {
      if (signal?.aborted) throw this.#aborted("webhook");
      const classified = error instanceof WorkerError ? error : classifyFailure(error, { stage: "webhook" });
      if (isResultContention(classified)) {
        const deferred = await this.queue.defer(message.id, message.leaseToken, {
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
      const released = await this.queue.release(message.id, message.leaseToken, {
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
      if (released.deadLettered && job) await this.#fail(job.job_id, classified);
      return {
        retryScheduled: !released.deadLettered,
        deadLettered: released.deadLettered,
        error: classified.toContract()
      };
    }
  }

  async #retryOrFinish(jobId, error, attempt, deadline, leaseContext = null) {
    if (!error.retryable || attempt + 1 >= this.poll.maxAttempts) return this.#fail(jobId, error, leaseContext);
    const delayed = await this.#delay(attempt, deadline, error.details?.retry_after_seconds);
    return delayed ? null : this.#expire(jobId, leaseContext);
  }

  async #delay(attempt, deadline, retryAfterSeconds = null) {
    const delay = Math.min(
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : exponentialBackoff(attempt, this.poll),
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

  async #persistResult(jobId, reference, deadline, leaseContext = null, externalSignal = null) {
    if (externalSignal?.aborted) throw this.#aborted("result");
    let job = await this.#requiredJob(jobId);
    if (TERMINAL.has(job.state)) return await this.jobs.publicJob(jobId);
    if (job.state === "queued") {
      await this.#transition(jobId, "in_progress");
      job = await this.#requiredJob(jobId);
    }
    let token = this.idFactory();
    const remaining = deadline - this.clock();
    if (remaining <= 0) throw this.#timeout("result");
    const claim = await this.jobs.claimResult(jobId, {
      token,
      leaseMs: Math.max(1, Math.min(this.poll.resultLeaseMs, remaining)),
      now: this.clock()
    });
    if (claim && typeof claim === "object" && claim.claimed) token = claim.leaseToken;
    if (claim !== true && !claim?.claimed) {
      const current = await this.#requiredJob(jobId);
      if (TERMINAL.has(current.state)) return await this.jobs.publicJob(jobId);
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
      if (job.kind !== "llm" && typeof this.objectStore?.getByIdempotencyKey === "function") {
        stored = await this.#withinDeadline(
          (signal) => this.objectStore.getByIdempotencyKey({
            workspaceId: job.workspace_id,
            idempotencyKey,
            signal
          }),
          deadline,
          "object_receipt",
          externalSignal
        );
      }
      if (!stored) {
        const result = await this.#withinDeadline(
          (signal) => this.#providerForJob(job).result(reference, { signal }),
          deadline,
          "result",
          externalSignal
        );
        if (result?.structuredResult) {
          const updated = await this.jobs.completeStructuredResult(jobId, token, {
            state: "succeeded",
            completed_at: this.#nowIso(),
            result: result.structuredResult
          }, { now: this.clock(), leaseContext });
          if (!updated.updated) throw new WorkerError("PROVIDER_UNAVAILABLE", "Structured result persistence lease was lost", { retryable: true, details: { stage: "result_persistence" } });
          if (updated.acknowledged) leaseContext.acknowledged = true;
          completed = true;
          return await this.jobs.publicJob(jobId);
        }
        assertSafeProviderUrl(result.temporaryUrl);
        let downloaded;
        try {
          downloaded = await this.#withinDeadline(
            (signal) => this.downloader.download(result.temporaryUrl, {
              signal,
              maxBytes: this.output.maxBytes,
              contentType: result.mimeType,
              requireMediaValidation: this.output.requireMediaValidation,
              ...(this.output.mediaValidator ? { mediaValidator: this.output.mediaValidator } : {})
            }),
            deadline,
            "output_download",
            externalSignal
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
              metadata: { ...(result.metadata ?? {}), ...(validated.probeMetadata ? { probe: validated.probeMetadata, validation: "ffprobe+decode" } : {}) },
              idempotencyKey,
              jobId,
              signal
            }),
            deadline,
            "object_store",
            externalSignal
          );
        } catch (error) {
          if (error instanceof WorkerError) throw error;
          throw downloadFailure(error);
        }
      }
      validatePersistedOutput(job.kind, stored, this.output);
      const updated = await this.jobs.completeResult(jobId, token, {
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
      }, { now: this.clock(), leaseContext });
      if (!updated.updated) {
        const current = await this.#requiredJob(jobId);
        if (TERMINAL.has(current.state)) return await this.jobs.publicJob(jobId);
        if (this.clock() >= deadline) throw this.#timeout("result_persistence");
        throw new WorkerError("PROVIDER_UNAVAILABLE", "Result persistence lease was lost", {
          retryable: true,
          details: { stage: "result_persistence" }
        });
      }
      if (updated.acknowledged) leaseContext.acknowledged = true;
      completed = true;
      return await this.jobs.publicJob(jobId);
    } finally {
      if (!completed) await this.jobs.releaseResult(jobId, token);
    }
  }

  async #completeWebhook(eventId, message) {
    if (!await this.webhookInbox.completeAndAck(eventId, this.queue, message.id, message.leaseToken)) {
      throw new WorkerError("INTERNAL_ERROR", "Webhook queue lease was lost before acknowledgement", {
        retryable: true,
        details: { stage: "webhook_queue" }
      });
    }
  }

  async #withinDeadline(operation, deadline, stage, externalSignal = null) {
    const remaining = deadline - this.clock();
    if (remaining <= 0) throw this.#timeout(stage);
    let timer;
    const controller = new AbortController();
    let rejectExternal;
    const abort = () => {
      controller.abort(externalSignal?.reason);
      rejectExternal?.(this.#aborted(stage));
    };
    externalSignal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([
        Promise.resolve().then(() => operation(controller.signal)),
        ...(externalSignal ? [new Promise((_, reject) => {
          if (externalSignal.aborted) reject(this.#aborted(stage));
          else rejectExternal = reject;
        })] : []),
        new Promise((_, reject) => {
          timer = this.setTimer(() => {
            controller.abort();
            reject(this.#timeout(stage));
          }, remaining);
        })
      ]);
    } finally {
      if (timer !== undefined) this.clearTimer(timer);
      externalSignal?.removeEventListener("abort", abort);
    }
  }

  #timeout(stage) {
    return new WorkerError("PROVIDER_TIMEOUT", "Worker operation deadline elapsed", {
      retryable: true,
      details: { stage }
    });
  }

  #aborted(stage) {
    return new WorkerError("PROVIDER_UNAVAILABLE", "Worker operation was interrupted for shutdown", {
      retryable: true,
      details: { stage, reason: "shutdown" }
    });
  }

  async #expire(jobId, leaseContext = null) {
    return await this.#transition(jobId, "expired", {
      completed_at: this.#nowIso(),
      error: new WorkerError("PROVIDER_TIMEOUT", "Provider polling deadline elapsed", {
        retryable: true,
        details: { stage: "poll" }
      }).toContract()
    }, leaseContext);
  }

  async #fail(jobId, error, leaseContext = null) {
    return await this.#transition(jobId, "failed", {
      completed_at: this.#nowIso(),
      error: error.toContract()
    }, leaseContext);
  }

  async #transition(jobId, state, changes = {}, leaseContext = null) {
    const current = await this.#requiredJob(jobId);
    if (leaseContext && typeof this.jobs.transitionAndAcknowledge === "function") {
      const result = await this.jobs.transitionAndAcknowledge(jobId, {
        expectedStates: ACTIVE,
        expectedVersion: current.version,
        changes: { ...changes, state },
        ...leaseContext
      });
      if (!result.updated && !result.acknowledged) throw lostQueueLease();
      leaseContext.acknowledged = result.acknowledged;
      return await this.jobs.publicJob(jobId);
    }
    if (TERMINAL.has(current.state)) return await this.jobs.publicJob(jobId);
    const result = await this.jobs.compareAndSet(jobId, {
      expectedStates: ACTIVE,
      expectedVersion: current.version,
      changes: { ...changes, state }
    });
    if (!result.updated) {
      throw new WorkerError("PROVIDER_UNAVAILABLE", "Job transition lost a concurrent update", {
        retryable: true,
        details: { stage: "job_fence" }
      });
    }
    return await this.jobs.publicJob(result.job?.job_id ?? jobId);
  }

  async #acknowledgeTerminal(jobId, leaseContext) {
    if (typeof this.jobs.transitionAndAcknowledge !== "function") return;
    const current = await this.#requiredJob(jobId);
    const result = await this.jobs.transitionAndAcknowledge(jobId, {
      expectedStates: [current.state], expectedVersion: current.version,
      changes: { state: current.state }, ...leaseContext
    });
    if (!result.acknowledged) throw lostQueueLease();
    leaseContext.acknowledged = true;
  }

  async #withSubmissionLease(jobId, token, leaseMs, outerSignal, operation) {
    if (typeof this.jobs.renewSubmission !== "function") return operation(outerSignal);
    const controller = new AbortController();
    const abort = () => controller.abort(outerSignal?.reason);
    outerSignal?.addEventListener("abort", abort, { once: true });
    let lost = false;
    let stopped = false;
    let renewing = false;
    let timer;
    const renew = async () => {
      if (renewing || lost || stopped) return;
      renewing = true;
      try {
        lost = !await this.jobs.renewSubmission(jobId, token, leaseMs);
      } catch {
        lost = true;
      } finally {
        renewing = false;
      }
      if (lost) controller.abort();
      if (!lost && !stopped) {
        timer = this.setTimer(renew, Math.max(1, Math.floor(leaseMs / 3)));
        timer?.unref?.();
      }
    };
    timer = this.setTimer(renew, Math.max(1, Math.floor(leaseMs / 3)));
    timer?.unref?.();
    try {
      const result = await operation(controller.signal);
      if (lost) throw lostSubmissionLease();
      return result;
    } finally {
      stopped = true;
      this.clearTimer(timer);
      outerSignal?.removeEventListener("abort", abort);
    }
  }

  async #requiredJob(jobId) {
    const job = await this.jobs.get(jobId);
    if (!job) throw new WorkerError("JOB_NOT_FOUND", "Job does not exist");
    return job;
  }

  #providerForRequest(request) {
    return this.providerRegistry ? this.providerRegistry.resolve(request) : this.provider;
  }

  #providerForJob(job) {
    return this.#providerForRequest({ provider: job.provider, model: job.model, kind: job.kind });
  }

  #nowIso() {
    return new Date(this.clock()).toISOString();
  }
}

function providerJobMessage(jobId) {
  return { kind: "provider.job", jobId };
}

function queueLeaseContext(message, eventId = null) {
  if (!message || typeof message.id !== "string" || typeof message.leaseToken !== "string") {
    throw new WorkerError("INVALID_REQUEST", "Durable queue lease context is invalid");
  }
  return { messageId: message.id, leaseToken: message.leaseToken, eventId, acknowledged: false };
}

function webhookEventFromMessage(payload) {
  if (payload?.kind === "provider.webhook") return projectProviderEvent(payload.event);
  return projectProviderEvent(payload);
}

function projectProviderEvent(value) {
  const eventId = requiredEventString(value?.eventId, "eventId");
  const externalJobId = requiredEventString(value?.externalJobId, "externalJobId");
  const videoId = requiredEventString(value?.videoId, "videoId");
  assertProviderState(value?.state, "webhook");
  return {
    ...(typeof value.provider === "string" && value.provider.trim() !== ""
      ? { provider: value.provider.trim() }
      : {}),
    eventId, externalJobId, videoId, state: value.state,
    ...(typeof value.nonce === "string" && value.nonce.trim() !== "" ? { nonce: value.nonce.trim() } : {}),
    ...(Number.isFinite(value.timestamp) ? { timestamp: value.timestamp } : {}),
    ...(value.state === "failed" ? { error: projectProviderFailure(value.error) } : {})
  };
}

function projectProviderFailure(error) {
  return {
    message: typeof error?.message === "string" ? error.message.slice(0, 500) : "Provider operation failed",
    retryable: error?.retryable === true
  };
}

function requiredEventString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", `Provider event is missing ${field}`);
  }
  return value.trim();
}

function assertProviderState(state, stage) {
  if (!PROVIDER_EVENT_STATES.has(state)) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported state", {
      details: { stage }
    });
  }
}

function assertCancellationState(state) {
  if (!new Set(["cancelled", "queued", "in_progress", "completed", "succeeded", "failed", "expired"]).has(state)) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported cancellation state");
  }
}

function lostQueueLease() {
  return new WorkerError("PROVIDER_UNAVAILABLE", "Queue lease was lost before business mutation", {
    retryable: true,
    details: { stage: "queue_fence" }
  });
}

function lostSubmissionLease() {
  return new WorkerError("PROVIDER_UNAVAILABLE", "Submission lease was lost during Provider handoff", {
    retryable: true,
    details: { stage: "submit_fence" }
  });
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
  return { body: bytes, contentType, ...(downloaded?.probeMetadata ? { probeMetadata: downloaded.probeMetadata } : {}) };
}

function validatePersistedOutput(kind, stored, { maxBytes, requireMediaValidation = false }) {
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
  if (requireMediaValidation && (!stored.metadata?.probe || stored.metadata.validation !== "ffprobe+decode")) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Persisted provider output lacks verified media metadata");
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
  try {
    return assertPublicProviderUrl(value);
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL is invalid", { cause: error });
  }
}
