import { setTimeout as delay } from "node:timers/promises";
import { ControlPlaneTaskRuntime, assertControlPlaneTaskLeasePort } from "./control-plane-port.js";

export class DurableQueueRuntime {
  constructor({
    queue,
    handler,
    owner,
    leaseMs = 30_000,
    idleMs = 250,
    renewEveryMs = Math.max(1, Math.floor(leaseMs / 3)),
    shutdownTimeoutMs = 10_000
  } = {}) {
    if (!queue || typeof handler !== "function") throw new TypeError("queue and handler are required");
    if (typeof owner !== "string" || owner.trim() === "") throw new TypeError("owner is required");
    this.queue = queue;
    this.handler = handler;
    this.owner = owner;
    this.leaseMs = positive(leaseMs, "leaseMs");
    this.idleMs = positive(idleMs, "idleMs");
    this.renewEveryMs = positive(renewEveryMs, "renewEveryMs");
    this.shutdownTimeoutMs = positive(shutdownTimeoutMs, "shutdownTimeoutMs");
    this.accepting = false;
    this.loopPromise = null;
    this.loopController = null;
    this.active = null;
    this.running = false;
    this.lastError = null;
  }

  start() {
    if (this.loopPromise) return this.loopPromise;
    this.accepting = true;
    this.loopController = new AbortController();
    this.lastError = null;
    this.loopPromise = this.#runLoop();
    return this.loopPromise;
  }

  async stop() {
    const deadline = Date.now() + this.shutdownTimeoutMs;
    this.accepting = false;
    this.loopController?.abort();
    const active = this.active;
    if (active) {
      active.controller.abort();
      active.leaseValid = false;
      clearInterval(active.renew);
      await boundedCall(
        this.queue.defer(active.message.id, active.message.leaseToken, { delayMs: 0 }),
        remaining(deadline)
      ).catch(() => {});
    }
    if (!this.loopPromise) return;
    await Promise.race([
      this.loopPromise.then(() => true),
      delay(remaining(deadline), undefined, { ref: false }).then(() => false)
    ]);
  }

  status() {
    return {
      accepting: this.accepting,
      running: this.running,
      active: Boolean(this.active),
      lastError: this.lastError
    };
  }

  async #runLoop() {
    this.running = true;
    try {
      await this.#loop();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : "Queue runtime failed";
      this.accepting = false;
    } finally {
      this.running = false;
      this.loopPromise = null;
      this.loopController = null;
    }
  }

  async #loop() {
    while (this.accepting) {
        const message = await this.queue.lease({ owner: this.owner, leaseMs: this.leaseMs });
        if (!message) {
          try {
            await delay(this.idleMs, undefined, { signal: this.loopController.signal });
          } catch (error) {
            if (error?.name !== "AbortError") throw error;
          }
          continue;
        }
        if (message.state === "dead_letter") continue;
        await this.#process(message);
    }
  }

  async #process(message) {
    const controller = new AbortController();
    const active = { message, controller, leaseValid: true, renew: null };
    const renew = setInterval(async () => {
      try {
        active.leaseValid = await this.queue.renew(message.id, message.leaseToken, this.leaseMs);
        if (!active.leaseValid) controller.abort();
      } catch {
        active.leaseValid = false;
        controller.abort();
      }
    }, this.renewEveryMs);
    renew.unref?.();
    active.renew = renew;
    this.active = active;
    try {
      const outcome = await this.handler(message, { signal: controller.signal });
      if (outcome?.settled === true) return;
      if (!active.leaseValid || !await this.queue.ack(message.id, message.leaseToken)) {
        throw new Error("queue lease was lost before acknowledgement");
      }
    } catch (error) {
      const retryable = error?.retryable !== false;
      if (active.leaseValid) {
        if (controller.signal.aborted && !this.accepting) {
          await boundedCall(
            this.queue.defer(message.id, message.leaseToken, { delayMs: 0 }),
            this.shutdownTimeoutMs
          );
        } else {
          await boundedCall(
            this.queue.release(message.id, message.leaseToken, { retryable, error }),
            this.shutdownTimeoutMs
          );
        }
      }
    } finally {
      clearInterval(renew);
      this.active = null;
    }
  }
}

export class DurableMediaRuntime {
  constructor({
    queue,
    worker,
    controlPlaneTasks,
    providerReady,
    workerId,
    taskRuntime = {},
    ...runtimeOptions
  } = {}) {
    if (!queue || !worker || typeof worker.run !== "function" ||
        typeof worker.processWebhookMessage !== "function") {
      throw new TypeError("queue and MediaWorker are required");
    }
    assertControlPlaneTaskLeasePort(controlPlaneTasks);
    if (typeof providerReady !== "function") throw new TypeError("providerReady must be a function");
    this.queue = queue;
    this.worker = worker;
    this.providerReady = providerReady;
    this.runtime = new DurableQueueRuntime({
      queue,
      ...runtimeOptions,
      handler: (message, context) => this.#dispatch(message, context)
    });
    this.tasks = new ControlPlaneTaskRuntime({
      controlPlaneTasks,
      worker,
      workerId,
      ...taskRuntime
    });
  }

  start() {
    let ready = false;
    try { ready = this.providerReady() === true; } catch {}
    if (!ready) return Promise.resolve();
    const queue = this.runtime.start();
    const tasks = this.tasks.start();
    return Promise.all([queue, tasks]);
  }

  async stop() {
    await Promise.all([this.runtime.stop(), this.tasks.stop()]);
  }

  status() {
    const queue = this.runtime.status();
    const tasks = this.tasks.status();
    let providerReady = false;
    try { providerReady = this.providerReady() === true; } catch {}
    const lastError = queue.lastError ?? tasks.lastError;
    return {
      accepting: queue.accepting && tasks.accepting && providerReady && !lastError,
      running: queue.running && tasks.running,
      active: queue.active || tasks.active,
      providerReady,
      controlPlaneReady: tasks.running && !tasks.lastError,
      lastError
    };
  }

  async #dispatch(message, { signal } = {}) {
    if (message.payload?.kind === "provider.job") {
      await this.worker.run(requiredId(message.payload.jobId, "jobId"), { message, signal });
      return { settled: true };
    }
    if (message.payload?.kind === "provider.webhook") {
      await this.worker.processWebhookMessage(message, { signal });
      return { settled: true };
    }
    const error = new Error("Unsupported durable media message kind");
    error.retryable = false;
    throw error;
  }
}

function requiredId(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value;
}

async function boundedCall(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Runtime dependency operation timed out")), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function positive(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

function remaining(deadline) {
  return Math.max(1, deadline - Date.now());
}
