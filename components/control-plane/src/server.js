import { readFileSync } from "node:fs";
import { createHttpService } from "./http.js";
import { ControlPlane } from "./index.js";
import { PostgresControlPlane } from "./postgres.js";
import { S3ObjectStore } from "./object-store.js";

const host = process.env.HOST ?? "127.0.0.1";
const port = parsePositiveInteger(process.env.PORT ?? "3000", "PORT", { allowZero: true });
const shutdownTimeoutMs = parsePositiveInteger(process.env.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS");
const verifyBearer = process.env.CONTROL_PLANE_AUTH_FILE
  ? createFileBearerVerifier(process.env.CONTROL_PLANE_AUTH_FILE)
  : async () => null;
const controlPlane = createRuntimeControlPlane(process.env);

const service = createHttpService({ controlPlane, host, port, shutdownTimeoutMs, verifyBearer });
try {
  await service.start();
} catch {
  process.stderr.write("Control Plane startup failed; check PostgreSQL configuration and availability.\n");
  await controlPlane.close?.().catch(() => {});
  process.exitCode = 1;
  throw new Error("Control Plane startup failed");
}

let shutdownStarted = false;
const shutdown = async () => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  await service.stop();
  process.off("SIGTERM", shutdown);
  process.off("SIGINT", shutdown);
  process.exitCode = 0;
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.send?.({ type: "ready", address: service.address() });

export function createFileBearerVerifier(path) {
  const source = JSON.parse(readFileSync(path, "utf8"));
  if (!source || typeof source !== "object" || !Array.isArray(source.tokens)) {
    throw new Error("CONTROL_PLANE_AUTH_FILE must contain a tokens array");
  }
  const entries = new Map();
  for (const entry of source.tokens) {
    if (!entry || typeof entry.token !== "string" || entry.token.length === 0 || !entry.principal) {
      throw new Error("CONTROL_PLANE_AUTH_FILE contains an invalid token entry");
    }
    entries.set(entry.token, structuredClone(entry.principal));
  }
  return async (token) => entries.has(token) ? structuredClone(entries.get(token)) : null;
}

export function createRuntimeControlPlane(environment) {
  if (environment.CONTROL_PLANE_REPOSITORY === "memory") return new ControlPlane();
  if (environment.CONTROL_PLANE_REPOSITORY && environment.CONTROL_PLANE_REPOSITORY !== "postgres") {
    throw new Error("CONTROL_PLANE_REPOSITORY must be postgres or memory");
  }
  if (!environment.DATABASE_URL && !environment.PGHOST) {
    throw new Error("DATABASE_URL or PGHOST is required for PostgreSQL persistence");
  }
  const password = environment.PGPASSWORD_FILE
    ? readFileSync(environment.PGPASSWORD_FILE, "utf8").trim()
    : environment.PGPASSWORD;
  const poolOptions = {
    max: parsePositiveInteger(environment.PGPOOL_MAX ?? "10", "PGPOOL_MAX"),
    connectionTimeoutMillis: parsePositiveInteger(environment.PGCONNECT_TIMEOUT_MS ?? "5000", "PGCONNECT_TIMEOUT_MS"),
    idleTimeoutMillis: parsePositiveInteger(environment.PGIDLE_TIMEOUT_MS ?? "30000", "PGIDLE_TIMEOUT_MS")
  };
  if (environment.DATABASE_URL) {
    poolOptions.connectionString = environment.DATABASE_URL;
    if (password) poolOptions.password = password;
  }
  else {
    poolOptions.host = environment.PGHOST;
    poolOptions.port = parsePositiveInteger(environment.PGPORT ?? "5432", "PGPORT");
    poolOptions.database = environment.PGDATABASE;
    poolOptions.user = environment.PGUSER;
    if (password) poolOptions.password = password;
  }
  return new PostgresControlPlane({
    objectStore: createObjectStore(environment),
    poolOptions,
    migrations: {
      lockTimeoutMs: parsePositiveInteger(environment.MIGRATION_LOCK_TIMEOUT_MS ?? "10000", "MIGRATION_LOCK_TIMEOUT_MS"),
      statementTimeoutMs: parsePositiveInteger(environment.MIGRATION_STATEMENT_TIMEOUT_MS ?? "60000", "MIGRATION_STATEMENT_TIMEOUT_MS")
    }
  });
}

function createObjectStore(environment) {
  const endpoint = environment.OBJECT_STORE_ENDPOINT;
  const accessKey = readOptionalSecret(environment.OBJECT_STORE_ACCESS_KEY_FILE, environment.OBJECT_STORE_ACCESS_KEY);
  const secretKey = readOptionalSecret(environment.OBJECT_STORE_SECRET_KEY_FILE, environment.OBJECT_STORE_SECRET_KEY);
  if (!endpoint || !accessKey || !secretKey || !environment.OBJECT_BUCKET) return null;
  return new S3ObjectStore({
    endpoint,
    publicEndpoint: environment.OBJECT_STORE_PUBLIC_ENDPOINT ?? "https://objects.auto-cut.invalid",
    bucket: environment.OBJECT_BUCKET,
    accessKey,
    secretKey,
    region: environment.OBJECT_STORE_REGION ?? "us-east-1"
  });
}

function readOptionalSecret(file, value) {
  if (file) return readFileSync(file, "utf8").trim();
  return value?.trim() || null;
}

function parsePositiveInteger(value, name, { allowZero = false } = {}) {
  const number = Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isInteger(number) || number < minimum || number > 65_535 && name === "PORT") {
    throw new Error(`${name} is invalid`);
  }
  return number;
}
