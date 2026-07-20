import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { DurableWorkerStore } from "./durable-store.js";
import { createHealthService } from "./health.js";
import { RedisQueueSignals } from "./redis-signals.js";
import { createProductionRuntime } from "./composition.js";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runStandalone({
    runtimeFactory: process.env.WORKER_RUNTIME_MODE === "production"
      ? ({ store }) => createProductionRuntime({ environment: process.env, store })
      : null
  });
}

export async function runStandalone({
  environment = process.env,
  writeError = writeStderr,
  setExitCode = (value) => { process.exitCode = value; },
  installSignals = true,
  runtime = null,
  runtimeFactory = null,
  storeFactory = createDurableStore,
  healthServiceFactory = createHealthService
} = {}) {
  let store;
  let service;
  let selectedRuntime;
  try {
    store = await storeFactory(environment);
    await store.initialize();
    const unavailableRuntime = {
      start() {},
      status() {
        return {
          accepting: false,
          running: false,
          lastError: "Provider and Control Plane task handlers are not injected"
        };
      },
      async stop() {}
    };
    selectedRuntime = runtime ?? await runtimeFactory?.({ store, queue: store }) ?? unavailableRuntime;
    for (const method of ["start", "stop", "status"]) {
      if (typeof selectedRuntime?.[method] !== "function") throw new TypeError(`runtime.${method} is required`);
    }
    const runtimePromise = selectedRuntime.start();
    runtimePromise?.catch?.(() => {});
    await Promise.resolve();
    service = healthServiceFactory({
      dependencies: store,
      runtime: selectedRuntime,
      host: environment.HOST ?? "127.0.0.1",
      port: integer(environment.PORT ?? "3001", "PORT", { allowZero: true }),
      shutdownTimeoutMs: integer(environment.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS")
    });
    await service.start();
  } catch {
    await writeError("Media Worker startup failed; check dependency configuration.\n");
    await service?.stop().catch(() => {});
    if (!service) {
      try { await selectedRuntime?.stop?.(); } catch {}
    }
    await store?.close().catch(() => {});
    setExitCode(1);
    return { started: false };
  }

  let stopping = false;
  const shutdownTimeoutMs = integer(environment.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS");
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await within((async () => {
        await service.stop();
        await store.close();
      })(), shutdownTimeoutMs);
      setExitCode(0);
    } catch {
      await writeError("Media Worker shutdown did not complete cleanly.\n");
      if (installSignals) process.exit(1);
      else setExitCode(1);
    }
  };
  if (installSignals) {
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    const status = selectedRuntime.status();
    process.send?.({ type: "ready", address: service.address(), ready: status.accepting === true && status.running === true && !status.lastError });
  }
  return { started: true, address: service.address(), runtime: selectedRuntime, stop };
}

function createDurableStore(environment) {
  const pool = new Pool(postgresOptions(environment));
  const signals = new RedisQueueSignals({
    ...redisOptions(environment),
    key: environment.REDIS_QUEUE_KEY ?? "auto-cut:media-worker:queue-due",
    timeoutMs: integer(environment.REDIS_TIMEOUT_MS ?? "5000", "REDIS_TIMEOUT_MS")
  });
  return new DurableWorkerStore({
    pool,
    signals,
    maxAttempts: integer(environment.WORKER_MAX_ATTEMPTS ?? "3", "WORKER_MAX_ATTEMPTS")
  });
}

async function writeStderr(message) {
  await new Promise((resolve) => process.stderr.write(message, resolve));
}

export function postgresOptions(env) {
  const password = secret(env.PGPASSWORD, env.PGPASSWORD_FILE);
  if (env.DATABASE_URL) {
    return {
      connectionString: env.DATABASE_URL,
      options: "-c search_path=public,pg_catalog",
      connectionTimeoutMillis: integer(env.PGCONNECT_TIMEOUT_MS ?? "5000", "PGCONNECT_TIMEOUT_MS"),
      query_timeout: integer(env.PGQUERY_TIMEOUT_MS ?? "5000", "PGQUERY_TIMEOUT_MS"),
      statement_timeout: integer(env.PGSTATEMENT_TIMEOUT_MS ?? "5000", "PGSTATEMENT_TIMEOUT_MS"),
      ...(password ? { password } : {})
    };
  }
  if (!env.PGHOST) throw new Error("DATABASE_URL or PGHOST is required");
  return {
    host: env.PGHOST,
    port: integer(env.PGPORT ?? "5432", "PGPORT"),
    database: env.PGDATABASE,
    user: env.PGUSER,
    ...(password ? { password } : {}),
    max: integer(env.PGPOOL_MAX ?? "10", "PGPOOL_MAX"),
    connectionTimeoutMillis: integer(env.PGCONNECT_TIMEOUT_MS ?? "5000", "PGCONNECT_TIMEOUT_MS"),
    query_timeout: integer(env.PGQUERY_TIMEOUT_MS ?? "5000", "PGQUERY_TIMEOUT_MS"),
    statement_timeout: integer(env.PGSTATEMENT_TIMEOUT_MS ?? "5000", "PGSTATEMENT_TIMEOUT_MS"),
    options: "-c search_path=public,pg_catalog"
  };
}

export function redisOptions(env) {
  const password = secret(env.REDIS_PASSWORD, env.REDIS_PASSWORD_FILE);
  if (env.REDIS_URL) {
    const url = new URL(env.REDIS_URL);
    if (url.protocol !== "redis:") throw new Error("REDIS_URL must use redis protocol");
    return { host: url.hostname, port: integer(url.port || "6379", "REDIS_PORT"), password: password || decodeURIComponent(url.password) || null };
  }
  if (!env.REDIS_HOST) throw new Error("REDIS_URL or REDIS_HOST is required");
  return {
    host: env.REDIS_HOST,
    port: integer(env.REDIS_PORT ?? "6379", "REDIS_PORT"),
    password: password || null
  };
}

function secret(value, path) {
  return path ? readFileSync(path, "utf8").trim() : value;
}

function integer(value, name, { allowZero = false } = {}) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < (allowZero ? 0 : 1) || result > 65_535 && name.endsWith("PORT")) {
    throw new Error(`${name} is invalid`);
  }
  return result;
}

async function within(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("shutdown timed out")), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
