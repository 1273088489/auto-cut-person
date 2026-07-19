import { createConnection } from "node:net";

export class RedisQueueSignals {
  constructor({
    host = "127.0.0.1",
    port = 6379,
    password = null,
    key = "auto-cut:media-worker:queue-due",
    timeoutMs = 5000
  } = {}) {
    this.host = host;
    this.port = port;
    this.password = password;
    this.key = key;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("Redis timeoutMs must be positive");
    this.timeoutMs = timeoutMs;
    this.connection = null;
  }

  async connect() {
    if (this.connection && !this.connection.closed) return;
    this.connection = new RespConnection({ host: this.host, port: this.port, timeoutMs: this.timeoutMs });
    await this.connection.connect();
    if (this.password) await this.connection.command("AUTH", this.password);
    await this.ping();
  }

  async ping() { return await this.#command("PING"); }

  async schedule(messageId, dueAt) {
    await this.#command("ZADD", this.key, String(dueAt), messageId);
  }

  async remove(messageId) {
    await this.#command("ZREM", this.key, messageId);
  }

  async firstDue(now) {
    const results = await this.#command("ZRANGEBYSCORE", this.key, "-inf", String(now), "LIMIT", "0", "1");
    return results[0] ?? null;
  }

  async replace(messages) {
    await this.#command("DEL", this.key);
    for (const { id, dueAt } of messages) await this.schedule(id, dueAt);
  }

  async close() {
    await this.connection?.close();
    this.connection = null;
  }

  async #command(...parts) {
    if (!this.connection || this.connection.closed) await this.connect();
    return await this.connection.command(...parts);
  }
}

class RespConnection {
  constructor({ host, port, timeoutMs }) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
  }

  async connect() {
    this.socket = createConnection({ host: this.host, port: this.port });
    this.closed = false;
    this.socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.#drain();
    });
    this.socket.on("error", (error) => this.#fail(error));
    this.socket.on("close", () => {
      this.closed = true;
      this.#fail(new Error("Redis connection closed"));
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.socket?.destroy();
        reject(new Error("Redis connection timed out"));
      }, this.timeoutMs);
      timer.unref?.();
      this.socket.once("connect", () => { clearTimeout(timer); resolve(); });
      this.socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
  }

  command(...parts) {
    const payload = encode(parts);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(new Error("Redis command timed out"));
        this.socket?.destroy();
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.push({ resolve, reject, timer });
      this.socket.write(payload, (error) => {
        if (error) this.#fail(error);
      });
    });
  }

  async close() {
    if (!this.socket) return;
    const socket = this.socket;
    this.socket = null;
    if (this.closed) return;
    this.closed = true;
    socket.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, this.timeoutMs);
      timer.unref?.();
      socket.once("close", () => { clearTimeout(timer); resolve(); });
    });
  }

  #drain() {
    while (this.pending.length > 0) {
      const decoded = decode(this.buffer, 0);
      if (!decoded) return;
      this.buffer = this.buffer.subarray(decoded.offset);
      const pending = this.pending.shift();
      clearTimeout(pending.timer);
      if (decoded.error) pending.reject(decoded.error);
      else pending.resolve(decoded.value);
    }
  }

  #fail(error) {
    for (const pending of this.pending.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function encode(parts) {
  const buffers = [Buffer.from(`*${parts.length}\r\n`)];
  for (const part of parts) {
    const value = Buffer.from(String(part));
    buffers.push(Buffer.from(`$${value.length}\r\n`), value, Buffer.from("\r\n"));
  }
  return Buffer.concat(buffers);
}

function decode(buffer, offset) {
  if (buffer.length <= offset) return null;
  const marker = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf("\r\n", offset + 1);
  if (lineEnd < 0) return null;
  const line = buffer.toString("utf8", offset + 1, lineEnd);
  if (marker === "+") return { value: line, offset: lineEnd + 2 };
  if (marker === "-") return { error: new Error("Redis command failed"), offset: lineEnd + 2 };
  if (marker === ":") return { value: Number(line), offset: lineEnd + 2 };
  if (marker === "$") {
    const length = Number(line);
    if (length === -1) return { value: null, offset: lineEnd + 2 };
    const start = lineEnd + 2;
    if (buffer.length < start + length + 2) return null;
    return { value: buffer.toString("utf8", start, start + length), offset: start + length + 2 };
  }
  if (marker === "*") {
    const length = Number(line);
    let next = lineEnd + 2;
    const value = [];
    for (let index = 0; index < length; index += 1) {
      const item = decode(buffer, next);
      if (!item) return null;
      if (item.error) return item;
      value.push(item.value);
      next = item.offset;
    }
    return { value, offset: next };
  }
  return { error: new Error("Redis returned an unsupported response"), offset: buffer.length };
}
