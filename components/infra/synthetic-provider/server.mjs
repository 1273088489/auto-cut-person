import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";

const maxBodyBytes = 1024 * 1024;
const host = process.env.SYNTHETIC_PROVIDER_HOST || "0.0.0.0";
const port = integer(process.env.SYNTHETIC_PROVIDER_PORT || "443", "SYNTHETIC_PROVIDER_PORT");
const resultOrigin = new URL(process.env.SYNTHETIC_PROVIDER_RESULT_ORIGIN || "https://provider.invalid");
if (resultOrigin.protocol !== "https:" || resultOrigin.username || resultOrigin.password || resultOrigin.pathname !== "/") {
  throw new Error("SYNTHETIC_PROVIDER_RESULT_ORIGIN must be a credential-free HTTPS origin");
}

const [certificate, privateKey, token, media] = await Promise.all([
  readFile(required("SYNTHETIC_PROVIDER_CERT_FILE")),
  readFile(required("SYNTHETIC_PROVIDER_KEY_FILE")),
  readFile(required("SYNTHETIC_PROVIDER_TOKEN_FILE"), "utf8").then((value) => value.trim()),
  readFile(new URL("./synthetic-preview.mp4", import.meta.url))
]);
if (!token) throw new Error("Synthetic Provider token file is empty");

const polls = new Map();
const server = createServer({ cert: certificate, key: privateKey }, async (request, response) => {
  try {
    const url = new URL(request.url || "/", resultOrigin);
    if (request.method === "GET" && url.pathname === "/health/live") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/fixtures/synthetic-preview.mp4") {
      response.writeHead(200, {
        "content-type": "video/mp4",
        "cache-control": "no-store"
      });
      response.end(media);
      return;
    }
    if (!authorized(request.headers.authorization, token)) {
      sendJson(response, 401, { error: { code: "unauthorized", message: "Synthetic authorization rejected" } });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/videos") {
      const body = await readJson(request);
      if (typeof body.model !== "string" || typeof body.prompt !== "string" || !body.model || !body.prompt) {
        sendJson(response, 400, { error: { code: "invalid_request", message: "Synthetic video request rejected" } });
        return;
      }
      const suffix = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
      const taskId = `task-fixture-${suffix}`;
      const videoId = `video-fixture-${suffix}`;
      polls.set(videoId, 0);
      sendJson(response, 202, { task_id: taskId, video_id: videoId, status: "queued" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/agnesapi") {
      const videoId = url.searchParams.get("video_id") || "";
      if (!polls.has(videoId)) {
        sendJson(response, 404, { error: { code: "not_found", message: "Synthetic task not found" } });
        return;
      }
      const count = polls.get(videoId) ?? 0;
      polls.set(videoId, count + 1);
      if (count === 0) sendJson(response, 200, { video_id: videoId, status: "queued" });
      else if (count === 1) sendJson(response, 200, { video_id: videoId, status: "in_progress" });
      else sendJson(response, 200, {
        video_id: videoId,
        status: "completed",
        result_url: new URL("/fixtures/synthetic-preview.mp4", resultOrigin).toString(),
        mime_type: "video/mp4"
      });
      return;
    }
    sendJson(response, 404, { error: { code: "not_found", message: "Synthetic route not found" } });
  } catch {
    sendJson(response, 400, { error: { code: "invalid_request", message: "Synthetic request rejected" } });
  }
});

const stop = () => server.close(() => process.exit(0));
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
server.listen(port, host);

function required(name) {
  const value = process.env[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

function integer(value, name) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 65535) throw new Error(`${name} is invalid`);
  return result;
}

function authorized(header, expected) {
  const candidate = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "";
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJson(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBodyBytes) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (total === 0) throw new Error("request body is empty");
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("request body must be an object");
  return value;
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(body.length),
    "cache-control": "no-store"
  });
  response.end(body);
}
