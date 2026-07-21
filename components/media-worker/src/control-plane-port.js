import { setTimeout as delay } from "node:timers/promises";
import { WorkerError, classifyFailure } from "./errors.js";

export class ControlPlaneTaskLeasePort {
  capability = "generation";
  async claimTask(_input) { throw new Error("claimTask must be implemented"); }
  async renewTaskLease(_input) { throw new Error("renewTaskLease must be implemented"); }
  async completeTaskLease(_input) { throw new Error("completeTaskLease must be implemented"); }
}

export function assertControlPlaneTaskLeasePort(port) {
  if (port?.capability !== "generation") {
    throw new TypeError("controlPlaneTasks must be a trusted generation-scoped service port");
  }
  for (const method of ["claimTask", "renewTaskLease", "completeTaskLease"]) {
    if (typeof port?.[method] !== "function") {
      throw new TypeError(`controlPlaneTasks.${method} must be a function`);
    }
  }
  return port;
}

export class ControlPlaneTaskRuntime {
  constructor({
    controlPlaneTasks,
    worker,
    workerId,
    leaseSeconds = 60,
    idleMs = 250,
    renewEveryMs = Math.max(100, Math.floor(leaseSeconds * 1000 / 3)),
    observeEveryMs = 100,
    dependencyReady = () => true,
    shutdownTimeoutMs = 10_000
  } = {}) {
    this.controlPlaneTasks = assertControlPlaneTaskLeasePort(controlPlaneTasks);
    if (!worker || typeof worker.submit !== "function" || typeof worker.get !== "function") {
      throw new TypeError("MediaWorker is required");
    }
    if (typeof workerId !== "string" || workerId.trim() === "") throw new TypeError("workerId is required");
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
      throw new TypeError("leaseSeconds must be between 1 and 3600");
    }
    if (!Number.isInteger(idleMs) || idleMs < 1) throw new TypeError("idleMs must be positive");
    if (!Number.isInteger(renewEveryMs) || renewEveryMs < 1) throw new TypeError("renewEveryMs must be positive");
    if (!Number.isInteger(observeEveryMs) || observeEveryMs < 1) throw new TypeError("observeEveryMs must be positive");
    if (!Number.isInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1) {
      throw new TypeError("shutdownTimeoutMs must be positive");
    }
    this.worker = worker;
    this.workerId = workerId;
    this.leaseSeconds = leaseSeconds;
    this.idleMs = idleMs;
    this.renewEveryMs = renewEveryMs;
    this.observeEveryMs = observeEveryMs;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    if (typeof dependencyReady !== "function") throw new TypeError("dependencyReady must be a function");
    this.dependencyReady = dependencyReady;
    this.accepting = false;
    this.running = false;
    this.active = null;
    this.lastError = null;
    this.controller = null;
    this.loopPromise = null;
  }

  start() {
    if (this.loopPromise) return this.loopPromise;
    this.accepting = true;
    this.lastError = null;
    this.controller = new AbortController();
    this.loopPromise = this.#run();
    return this.loopPromise;
  }

  async stop() {
    this.accepting = false;
    this.controller?.abort();
    this.active?.controller.abort();
    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        delay(this.shutdownTimeoutMs, undefined, { ref: false })
      ]);
    }
  }

  status() {
    return {
      accepting: this.accepting,
      running: this.running,
      active: Boolean(this.active),
      lastError: this.lastError
    };
  }

  async #run() {
    this.running = true;
    try {
      while (this.accepting) {
        if (this.dependencyReady() !== true) {
          await abortableDelay(this.idleMs, this.controller.signal);
          continue;
        }
        let task;
        try {
          task = await this.controlPlaneTasks.claimTask({
            workerId: this.workerId,
            leaseSeconds: this.leaseSeconds,
            taskType: "generation"
          });
        } catch (error) {
          if (error?.retryable !== true) throw error;
          await abortableDelay(this.idleMs, this.controller.signal);
          continue;
        }
        if (!task) {
          await abortableDelay(this.idleMs, this.controller.signal);
          continue;
        }
        await this.#process(task);
      }
    } catch (error) {
      if (!(error?.name === "AbortError" && !this.accepting)) {
        this.lastError = "Control Plane task runtime failed";
        this.accepting = false;
      }
    } finally {
      this.running = false;
      this.active = null;
      this.loopPromise = null;
      this.controller = null;
    }
  }

  async #process(task) {
    const lease = taskLease(task, this.workerId);
    const deadlineAt = taskDeadline(task);
    const controller = new AbortController();
    const active = { controller, leaseLost: false, retryableLeaseFailure: false };
    this.active = active;
    let stopped = false;
    let timer;
    const renew = async () => {
      if (stopped || active.leaseLost) return;
      try {
        await this.controlPlaneTasks.renewTaskLease({ ...lease, leaseSeconds: this.leaseSeconds });
      } catch (error) {
        active.leaseLost = true;
        active.retryableLeaseFailure = error?.retryable === true;
        controller.abort();
      }
      if (!stopped && !active.leaseLost && this.accepting) {
        timer = setTimeout(renew, this.renewEveryMs);
        timer.unref?.();
      }
    };
    timer = setTimeout(renew, this.renewEveryMs);
    timer.unref?.();
    try {
      let job;
      try {
        const submitted = await this.worker.submit(taskRequest(task), {
          signal: controller.signal,
          deadlineAt
        });
        job = await this.#waitForTerminal(submitted.job_id, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          if (active.leaseLost && this.accepting && !active.retryableLeaseFailure) {
            throw new Error("Control Plane task lease became stale");
          }
          return;
        }
        const failure = error instanceof WorkerError ? error : classifyFailure(error, { stage: "task" });
        if (failure.retryable) return;
        job = { state: "failed", error: failure.toContract() };
      }
      if (active.leaseLost || !this.accepting || controller.signal.aborted) return;
      const state = terminalState(job.state);
      const completion = state === "succeeded" && typeof this.worker.getControlPlaneCompletion === "function"
        ? await this.worker.getControlPlaneCompletion(job.job_id)
        : null;
      try {
        await this.controlPlaneTasks.completeTaskLease({
          ...lease,
          state,
          ...(state === "succeeded" ? { result: controlPlaneResult(task, job, completion) } : { error: job.error ?? null })
        });
      } catch (error) {
        if (error?.retryable !== true) throw error;
      }
    } finally {
      stopped = true;
      clearTimeout(timer);
      if (this.active === active) this.active = null;
    }
  }

  async #waitForTerminal(jobId, signal) {
    while (true) {
      if (signal.aborted) throw abortError();
      const job = await this.worker.get(jobId);
      if (["succeeded", "failed", "cancelled", "expired"].includes(job.state)) return job;
      await delay(this.observeEveryMs, undefined, { signal });
    }
  }
}

function taskLease(task, workerId) {
  if (task?.type !== "generation") {
    throw new TypeError("generation-scoped port returned a non-generation task");
  }
  for (const [field, value] of [
    ["taskId", task?.id],
    ["workspaceId", task?.workspaceId],
    ["leaseToken", task?.leaseToken]
  ]) {
    if (typeof value !== "string" || value.trim() === "") throw new TypeError(`claimed task ${field} is required`);
  }
  if (task.leaseOwner !== workerId) throw new TypeError("claimed task lease owner does not match workerId");
  return {
    taskId: task.id,
    workspaceId: task.workspaceId,
    workerId,
    leaseToken: task.leaseToken
  };
}

function taskDeadline(task) {
  const createdAt = Date.parse(task?.createdAt);
  if (!Number.isFinite(createdAt) || !Number.isInteger(task?.timeoutSeconds) || task.timeoutSeconds < 1) {
    throw new TypeError("claimed generation task deadline fields are invalid");
  }
  return createdAt + task.timeoutSeconds * 1000;
}

function taskRequest(task) {
  const source = task?.input?.providerRequest ?? task?.input;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new WorkerError("INVALID_REQUEST", "Control Plane task has no Provider request");
  }
  return {
    ...source,
    request_id: task.id,
    workspace_id: task.workspaceId,
    idempotency_key: `control-task:${task.id}`
  };
}

function terminalState(state) {
  if (["succeeded", "failed", "cancelled", "expired"].includes(state)) return state;
  throw new Error("Worker did not reach a terminal state");
}

function controlPlaneResult(task, job, completion) {
  if (task?.operation !== "candidate_generation") return job.result ?? null;
  if (!completion?.receipt) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Candidate completion has no private receipt");
  const direction = task.input?.direction ?? {};
  return {
    candidate: {
      name: typeof direction.label === "string" && direction.label ? direction.label : "candidate",
      summary: typeof direction.summary === "string" && direction.summary ? direction.summary : "Generated candidate",
      duration: typeof direction.duration === "string" ? direction.duration : "",
      mood: typeof direction.mood === "string" && direction.mood ? direction.mood : "generated"
    },
    receipt: completion.receipt
  };
}

async function abortableDelay(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  }
}

function abortError() {
  const error = new Error("Control Plane task observation aborted");
  error.name = "AbortError";
  return error;
}
