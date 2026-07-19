import { createServer } from "node:http";

export function createHealthService({
  dependencies,
  runtime = null,
  host = "127.0.0.1",
  port = 3001,
  shutdownTimeoutMs = 5000
} = {}) {
  if (!dependencies || typeof dependencies.health !== "function") {
    throw new TypeError("dependencies.health is required");
  }
  if (!Number.isInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1) {
    throw new TypeError("shutdownTimeoutMs must be positive");
  }
  let ready = false;
  let server;
  const sockets = new Set();

  return {
    async start() {
      if (server) return server.address();
      const initial = await dependencies.health();
      if (!initial.ready) throw new Error("Worker dependencies are unavailable");
      ready = true;
      server = createServer(async (request, response) => {
        response.setHeader("content-type", "application/json");
        const runtimeStatus = runtime?.status?.() ?? {
          accepting: false,
          running: false,
          lastError: "Worker handlers are not injected"
        };
        const result = await evaluateHealthRequest({
          method: request.method,
          path: request.url,
          dependencies,
          accepting: ready && runtimeStatus.accepting === true &&
            runtimeStatus.running === true && !runtimeStatus.lastError
        });
        response.statusCode = result.statusCode;
        response.end(JSON.stringify(result.body));
      });
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },

    async stop() {
      ready = false;
      if (runtime) await within(runtime.stop(), shutdownTimeoutMs, "Worker runtime stop timed out");
      if (server) {
        const closing = new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections?.();
        });
        const completed = await Promise.race([
          closing.then(() => true),
          new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), shutdownTimeoutMs);
            timer.unref?.();
          })
        ]);
        if (!completed) {
          server.closeAllConnections?.();
          for (const socket of sockets) socket.destroy();
          await closing;
        }
        server = null;
      }
    },

    address() { return server?.address() ?? null; }
  };
}

async function within(promise, timeoutMs, message) {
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

export async function evaluateHealthRequest({ method, path, dependencies, accepting = true }) {
  if (method !== "GET" || !["/healthz", "/readyz"].includes(path)) {
    return { statusCode: 404, body: { error: { code: "RESOURCE_NOT_FOUND", message: "Resource not found" } } };
  }
  if (path === "/healthz") return { statusCode: 200, body: { status: "ok" } };
  const health = await dependencies.health().catch(() => ({
    ready: false,
    postgresql: "unavailable",
    redis: "unavailable"
  }));
  const statusCode = accepting && health.ready ? 200 : 503;
  return {
    statusCode,
    body: {
      status: statusCode === 200 ? "ready" : "not_ready",
      dependencies: { postgresql: health.postgresql, redis: health.redis }
    }
  };
}
