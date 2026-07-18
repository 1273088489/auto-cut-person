export class DiskQuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = "DiskQuotaError";
    this.code = "RENDER_DISK_QUOTA_EXCEEDED";
  }
}

export class BoundedResourcePool {
  #active = 0;
  #reservedBytes = 0;
  #queue = [];

  constructor({ maxConcurrency, diskQuotaBytes }) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new TypeError("maxConcurrency must be an integer >= 1");
    if (!Number.isSafeInteger(diskQuotaBytes) || diskQuotaBytes < 1) throw new TypeError("diskQuotaBytes must be a positive safe integer");
    this.maxConcurrency = maxConcurrency;
    this.diskQuotaBytes = diskQuotaBytes;
  }

  run({ reservationBytes, signal }, operation) {
    if (!Number.isSafeInteger(reservationBytes) || reservationBytes < 1) {
      return Promise.reject(new TypeError("reservationBytes must be a positive safe integer"));
    }
    if (reservationBytes > this.diskQuotaBytes) {
      return Promise.reject(new DiskQuotaError(`Render reservation ${reservationBytes} exceeds worker quota ${this.diskQuotaBytes}`));
    }
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
      const entry = { reservationBytes, signal, operation, resolve, reject };
      entry.abort = () => {
        const index = this.#queue.indexOf(entry);
        if (index === -1) return;
        this.#queue.splice(index, 1);
        reject(abortReason(signal));
        this.#drain();
      };
      signal?.addEventListener("abort", entry.abort, { once: true });
      this.#queue.push(entry);
      this.#drain();
    });
  }

  snapshot() {
    return { active: this.#active, queued: this.#queue.length, reservedBytes: this.#reservedBytes };
  }

  #drain() {
    while (this.#active < this.maxConcurrency && this.#queue.length > 0) {
      const entry = this.#queue[0];
      if (this.#reservedBytes + entry.reservationBytes > this.diskQuotaBytes) return;
      this.#queue.shift();
      entry.signal?.removeEventListener("abort", entry.abort);
      this.#active += 1;
      this.#reservedBytes += entry.reservationBytes;
      Promise.resolve()
        .then(entry.operation)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.#active -= 1;
          this.#reservedBytes -= entry.reservationBytes;
          this.#drain();
        });
    }
  }
}

export class KeyedMutex {
  #pools = new Map();

  async run(key, signal, operation) {
    let record = this.#pools.get(key);
    if (!record) {
      record = { users: 0, pool: new BoundedResourcePool({ maxConcurrency: 1, diskQuotaBytes: 1 }) };
      this.#pools.set(key, record);
    }
    record.users += 1;
    try {
      return await record.pool.run({ reservationBytes: 1, signal }, operation);
    } finally {
      record.users -= 1;
      if (record.users === 0) this.#pools.delete(key);
    }
  }
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("Renderer operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}
