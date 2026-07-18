import { readFileSync } from "node:fs";
import { createHttpService } from "./http.js";

const host = process.env.HOST ?? "127.0.0.1";
const port = parsePositiveInteger(process.env.PORT ?? "3000", "PORT", { allowZero: true });
const shutdownTimeoutMs = parsePositiveInteger(process.env.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS");
const verifyBearer = process.env.CONTROL_PLANE_AUTH_FILE
  ? createFileBearerVerifier(process.env.CONTROL_PLANE_AUTH_FILE)
  : async () => null;

const service = createHttpService({ host, port, shutdownTimeoutMs, verifyBearer });
await service.start();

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

function parsePositiveInteger(value, name, { allowZero = false } = {}) {
  const number = Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isInteger(number) || number < minimum || number > 65_535 && name === "PORT") {
    throw new Error(`${name} is invalid`);
  }
  return number;
}
