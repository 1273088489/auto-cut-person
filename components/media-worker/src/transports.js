import { createHash } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { spawn } from "node:child_process";
import { WorkerError } from "./errors.js";
import { sanitize } from "../../contracts/security/v1/sanitizer.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_GATEWAY_REQUEST_BYTES = 64 * 1024;
const MAX_GATEWAY_RESPONSE_BYTES = 1024 * 1024;

/** HTTP adapter for the NXT-007 Worker-facing Gateway contract. */
export class GatewayHttpTransport {
  constructor({ baseUrl, bearerToken, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch, allowInsecureHttp = false } = {}) {
    let origin;
    try { origin = new URL(baseUrl); } catch { throw new TypeError("Gateway baseUrl is invalid"); }
    const insecureHost = origin.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const insecureAllowed = allowInsecureHttp && origin.protocol === "http:" && (isLoopbackHost(insecureHost) || !insecureHost.includes(".") || insecureHost.endsWith(".internal") || insecureHost.endsWith(".invalid"));
    if ((origin.protocol !== "https:" && !insecureAllowed) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new TypeError("Gateway baseUrl must be a credential-free origin");
    if (typeof bearerToken !== "string" || bearerToken.trim() === "") throw new TypeError("Gateway bearerToken is required");
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
    this.baseUrl = origin.toString().replace(/\/$/, "");
    this.bearerToken = bearerToken;
    this.timeoutMs = boundedTimeout(timeoutMs);
    this.fetchImpl = fetchImpl;
  }

  async submit(input = {}, { signal } = {}) {
    validateGatewayVideoInput(input);
    return this.#json("POST", "/internal/v1/videos", input, {
      "Idempotency-Key": required(input.idempotency_key, "idempotency_key")
    }, signal);
  }

  async poll(path, { signal } = {}) {
    const normalized = typeof path === "string" ? path : "";
    const match = normalized.match(/^\/agnesapi\?video_id=(.+)$/);
    const videoId = match ? decodeURIComponent(match[1]) : normalized.match(/^\/internal\/v1\/videos\/([^/]+)(\/result)?$/)?.[1];
    if (!videoId) throw new WorkerError("INVALID_REQUEST", "Gateway video path is invalid");
    const suffix = normalized.endsWith("/result") ? "/result" : "";
    return this.#json("GET", `/internal/v1/videos/${encodeURIComponent(videoId)}${suffix}`, undefined, {}, signal);
  }

  async result(videoId, { signal } = {}) {
    return this.#json("GET", `/internal/v1/videos/${encodeURIComponent(required(videoId, "video_id"))}/result`, undefined, {}, signal);
  }

  async cancel(input = {}, { signal } = {}) {
    const videoId = required(input.video_id ?? input.videoId ?? input.task_id, "video_id");
    return this.#json("POST", `/internal/v1/videos/${encodeURIComponent(videoId)}/cancel`, {}, {}, signal);
  }

  async deepseekChat(input = {}, { signal } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input) || !Array.isArray(input.messages)) {
      throw new WorkerError("INVALID_REQUEST", "DeepSeek request is invalid");
    }
    return this.#json("POST", "/internal/v1/deepseek/chat", input, {}, signal);
  }

  async #json(method, path, body, extraHeaders = {}, signal) {
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Gateway operation was interrupted", { retryable: true, details: { stage: "gateway_transport" } });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const encodedBody = body === undefined ? null : JSON.stringify(body);
      if (encodedBody && Buffer.byteLength(encodedBody) > MAX_GATEWAY_REQUEST_BYTES) throw new WorkerError("INVALID_REQUEST", "Gateway request exceeds the size limit");
      const response = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.bearerToken}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...extraHeaders
        },
        ...(encodedBody === null ? {} : { body: encodedBody }),
        signal: controller.signal,
        redirect: "error"
      });
      const text = await readGatewayResponse(response, MAX_GATEWAY_RESPONSE_BYTES);
      const status = Number(response.status);
      const ok = response.ok ?? (status >= 200 && status < 300);
      let payload = {};
      try { payload = text ? JSON.parse(text) : {}; } catch { throw httpFailure(status, "Gateway returned invalid JSON"); }
      if (!ok) {
        throw gatewayError(status, response.headers?.get?.("retry-after"));
      }
      return payload;
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      if (error?.name === "AbortError") throw new WorkerError("PROVIDER_TIMEOUT", "Gateway operation timed out", { retryable: true, details: { stage: "gateway_transport" } });
      throw new WorkerError("PROVIDER_UNAVAILABLE", "Gateway is unavailable", { retryable: true, details: { stage: "gateway_transport" }, cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }
}

export class SafeHttpDownloader {
  constructor({ resolver = dnsLookup, requestImpl = null, proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? null, httpRequestImpl = httpRequest, tunneledRequestImpl = httpRequest, tlsConnectImpl = tlsConnect, timeoutMs = 30_000, idleTimeoutMs = 10_000, maxRedirects = 3, maxBytes = 256 * 1024 * 1024, mediaValidator = validateMediaBytes } = {}) {
    this.resolver = resolver;
    this.requestImpl = requestImpl;
    this.proxyUrl = proxyUrl == null || proxyUrl === "" ? null : validateProxyUrl(proxyUrl);
    this.httpRequestImpl = httpRequestImpl;
    this.tunneledRequestImpl = tunneledRequestImpl;
    this.tlsConnectImpl = tlsConnectImpl;
    this.timeoutMs = boundedTimeout(timeoutMs);
    this.idleTimeoutMs = boundedTimeout(idleTimeoutMs);
    this.maxRedirects = maxRedirects;
    this.maxBytes = maxBytes;
    this.mediaValidator = mediaValidator;
  }

  async download(value, { signal, maxBytes = this.maxBytes, contentType = null, requireMediaValidation = false, mediaValidator = this.mediaValidator } = {}) {
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Provider output download was interrupted", { retryable: true, details: { stage: "output_download" } });
    let current = assertDownloadUrl(value);
    for (let redirects = 0; ; redirects += 1) {
      const address = await resolvePublicAddress(current.hostname, this.resolver);
      const response = await this.#request(current, address, signal, maxBytes);
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        if (redirects >= this.maxRedirects) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output has too many redirects");
        const next = response.headers.location;
        if (!next) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output redirect is missing a location");
        response.resume?.();
        current = assertDownloadUrl(new URL(next, current).toString());
        continue;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new WorkerError(response.statusCode >= 500 ? "PROVIDER_UNAVAILABLE" : "OUTPUT_VALIDATION_FAILED", "Provider output download failed", { retryable: response.statusCode >= 500 || response.statusCode === 408 || response.statusCode === 429, details: { stage: "output_download", provider_status: response.statusCode } });
      }
      const rawLength = response.headers["content-length"];
      if (rawLength !== undefined && !/^\d+$/.test(String(rawLength))) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output content length is invalid");
      const declaredLength = Number(rawLength);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output exceeds the configured size limit");
      const responseType = normalizeMime(response.headers["content-type"]);
      const type = responseType && responseType !== "application/octet-stream" ? responseType : normalizeMime(contentType || responseType);
      const body = await readLimited(response, maxBytes, signal, this.idleTimeoutMs);
      if (!body.length) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output body is empty");
      if (Number.isFinite(declaredLength) && body.length !== declaredLength) {
        throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output length does not match Content-Length");
      }
      const probeMetadata = requireMediaValidation ? await mediaValidator(body, type, { signal }) : null;
      return { body, contentType: type || "application/octet-stream", mediaValidated: requireMediaValidation, ...(probeMetadata ? { probeMetadata } : {}) };
    }
  }

  async #request(url, address, signal, maxBytes) {
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Provider output download was interrupted", { retryable: true, details: { stage: "output_download" } });
    if (this.requestImpl) return this.requestImpl({ url, address, signal, maxBytes });
    if (this.proxyUrl) return this.#requestThroughProxy(url, signal);
    const client = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise((resolve, reject) => {
      const req = client(url, {
        method: "GET",
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        headers: { Accept: "video/*,image/*,application/octet-stream" },
        agent: false,
        lookup(_hostname, _options, callback) { callback(null, address, isIP(address)); }
      }, resolve);
      req.once("error", reject);
      const timer = setTimeout(() => req.destroy(Object.assign(new Error("download timeout"), { name: "TimeoutError" })), this.timeoutMs);
      timer.unref?.();
      const abort = () => req.destroy(Object.assign(new Error("download aborted"), { name: "AbortError" }));
      req.once("close", () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); });
      signal?.addEventListener("abort", abort, { once: true });
      req.end();
    });
  }

  async #requestThroughProxy(url, signal) {
    return await new Promise((resolve, reject) => {
      let request;
      let tunnelSocket;
      let tlsSocket;
      let responseBody;
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        request?.destroy();
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        reject(error);
      };
      const timer = setTimeout(() => {
        const error = Object.assign(new Error("download timeout"), { name: "TimeoutError" });
        if (responseBody) responseBody.destroy(error);
        else fail(error);
      }, this.timeoutMs);
      timer.unref?.();
      const abort = () => {
        const error = Object.assign(new Error("download aborted"), { name: "AbortError" });
        if (responseBody) responseBody.destroy(error);
        else fail(error);
      };
      signal?.addEventListener("abort", abort, { once: true });
      const proxy = this.proxyUrl;
      const targetPort = Number(url.port || 443);
      const authority = `${url.hostname}:${targetPort}`;
      const connectRequest = this.httpRequestImpl({
        host: proxy.hostname,
        port: Number(proxy.port || 80),
        method: "CONNECT",
        path: authority,
        headers: { Host: authority }
      });
      request = connectRequest;
      connectRequest.once("connect", (response, socket) => {
        tunnelSocket = socket;
        if (response.statusCode !== 200) {
          response.resume?.();
          fail(new Error("controlled egress proxy rejected CONNECT"));
          return;
        }
        tlsSocket = this.tlsConnectImpl({ socket, servername: url.hostname });
        tlsSocket.once("error", fail);
        tlsSocket.once("secureConnect", () => {
          const tunnelAgent = new HttpAgent({ keepAlive: false, maxSockets: 1 });
          tunnelAgent.createConnection = () => tlsSocket;
          request = this.tunneledRequestImpl({
            protocol: "http:",
            hostname: url.hostname,
            port: targetPort,
            path: `${url.pathname}${url.search}`,
            method: "GET",
            headers: {
              Accept: "video/*,image/*,application/octet-stream",
              Host: authority
            },
            agent: tunnelAgent
          }, (response) => {
            if (settled) return;
            settled = true;
            responseBody = response;
            responseBody.once("close", () => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", abort);
            });
            resolve(responseBody);
          });
          request.once("error", fail);
          request.end();
        });
      });
      connectRequest.once("error", fail);
      connectRequest.end();
    });
  }
}

/** Minimal S3-compatible adapter. The injected client owns signed HTTP details. */
export class S3PrivateObjectStore {
  constructor({ client, bucket, receipts = null, idFactory = () => cryptoRandomId() } = {}) {
    if (!client || typeof client.putObject !== "function") throw new TypeError("S3 client.putObject is required");
    if (typeof bucket !== "string" || bucket.trim() === "") throw new TypeError("S3 bucket is required");
    this.client = client; this.bucket = bucket; this.idFactory = idFactory; this.receipts = receipts; this.localReceipts = new Map();
  }
  async getByIdempotencyKey({ workspaceId, idempotencyKey }) {
    if (this.receipts?.getReceipt) return this.receipts.getReceipt({ workspaceId, idempotencyKey });
    return this.localReceipts.get(`${workspaceId}:${idempotencyKey}`) ?? null;
  }
  async putPrivate({ workspaceId, body, contentType, metadata = {}, idempotencyKey, jobId = null, signal } = {}) {
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Private object write was interrupted", { retryable: true, details: { stage: "object_store" } });
    if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object body must be bytes");
    const bytes = Buffer.from(body); if (!bytes.length) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object body is empty");
    const safeMetadata = projectObjectMetadata(metadata);
    const scoped = `${workspaceId}:${idempotencyKey}`; const digest = createHash("sha256").update(bytes).digest("hex");
    const resolvedJobId = jobId ?? receiptJobId(idempotencyKey);
    if (this.receipts?.recordReceipt && !resolvedJobId) throw new WorkerError("INVALID_REQUEST", "Private object receipt requires a job id");
    const prior = await this.getByIdempotencyKey({ workspaceId, idempotencyKey }); if (prior) { if (prior.sha256 !== digest) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object idempotency conflict"); return prior; }
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Private object write was interrupted", { retryable: true, details: { stage: "object_store" } });
    const key = `workspaces/${workspaceId}/provider-results/${createHash("sha256").update(String(idempotencyKey)).digest("hex")}`;
    await this.client.putObject({ bucket: this.bucket, key, body: bytes, contentType, metadata: safeMetadata, acl: "private", signal });
    const receipt = { asset_id: `asset_${createHash("sha256").update(`${key}:${digest}`).digest("hex").slice(0, 24)}`, object_key: key, sha256: digest, mime_type: normalizeMime(contentType), byte_size: bytes.length, access: "private", metadata: safeMetadata };
    if (this.receipts?.recordReceipt) return this.receipts.recordReceipt({ workspaceId, idempotencyKey, jobId: resolvedJobId, receipt });
    this.localReceipts.set(scoped, receipt); return receipt;
  }
}

export class FfmpegMediaValidator {
  constructor({ ffprobePath = "ffprobe", ffmpegPath = "ffmpeg", runner = runMediaTool } = {}) {
    this.ffprobePath = ffprobePath; this.ffmpegPath = ffmpegPath; this.runner = runner;
  }
  async validate(body, mime, { signal } = {}) {
    if (signal?.aborted) throw new WorkerError("PROVIDER_UNAVAILABLE", "Media validation was interrupted", { retryable: true, details: { stage: "media_validation" } });
    validateMediaBytes(body, mime);
    const probeText = await this.runner(this.ffprobePath, ["-v", "error", "-show_streams", "-show_format", "-of", "json", "pipe:0"], body, signal);
    let probe; try { probe = JSON.parse(probeText); } catch { throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Media probe returned invalid metadata"); }
    const video = Array.isArray(probe.streams) ? probe.streams.find((stream) => stream?.codec_type === "video") : null;
    if (!video || !Number.isInteger(video.width) || video.width <= 0 || !Number.isInteger(video.height) || video.height <= 0) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Media probe found no valid video stream");
    await this.runner(this.ffmpegPath, ["-v", "error", "-xerror", "-i", "pipe:0", "-map", "0:v:0", "-f", "null", "-"], body, signal);
    const duration = Number(probe.format?.duration ?? video.duration);
    const format = String(probe.format?.format_name ?? "").toLowerCase();
    if (!mimeMatchesFormat(mime, format)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Media container does not match declared MIME type");
    return { width: video.width, height: video.height, codec: String(video.codec_name ?? "unknown").slice(0, 64), format: format.slice(0, 64), ...(Number.isFinite(duration) && duration > 0 ? { duration_seconds: duration } : {}) };
  }
}

function assertDownloadUrl(value) {
  let url; try { url = new URL(value); } catch { throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL is invalid"); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname || !isPublicAddress(host)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result URL points to a non-public host");
  return url;
}
function validateProxyUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError("proxyUrl is invalid"); }
  if (url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !url.hostname) {
    throw new TypeError("proxyUrl must be a credential-free HTTP origin");
  }
  return url;
}
async function resolvePublicAddress(hostname, resolver) {
  let result; try { result = await resolver(hostname, { all: true, verbatim: true }); } catch { throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result host could not be resolved"); }
  const addresses = Array.isArray(result) ? result.map((item) => typeof item === "string" ? item : item?.address) : [result?.address ?? result];
  const address = addresses.find((item) => typeof item === "string");
  if (!address || addresses.some((item) => !isPublicAddress(item))) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result host resolved to a non-public address");
  return address;
}
async function readLimited(response, maxBytes, signal, idleTimeoutMs) {
  const chunks = []; let total = 0;
  const iterator = response[Symbol.asyncIterator]();
  for (;;) {
    const { done, value: chunk } = await nextChunk(iterator, response, idleTimeoutMs);
    if (done) break;
    if (signal?.aborted) { response.destroy?.(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); }
    total += chunk.length;
    if (total > maxBytes) { response.destroy?.(); throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output exceeds the configured size limit"); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function nextChunk(iterator, response, idleTimeoutMs) {
  let timer;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Object.assign(new Error("download idle timeout"), { name: "TimeoutError" });
          response.destroy?.(error);
          reject(error);
        }, idleTimeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function validateMediaBytes(body, mime) {
  const valid = mime?.startsWith("video/")
    ? (body.length >= 12 && body.subarray(4, 8).equals(Buffer.from("ftyp"))) || body.subarray(0, 4).equals(Buffer.from("RIFF")) || body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    : mime?.startsWith("image/") && (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) || body.subarray(0, 4).equals(Buffer.from("RIFF")));
  if (!valid) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider output media signature is invalid");
}
function normalizeMime(value) { return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : ""; }
function projectObjectMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object metadata is invalid");
  const safe = sanitize(value);
  let encoded;
  try { encoded = JSON.stringify(safe); } catch { throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object metadata is invalid"); }
  if (!safe || Array.isArray(safe) || encoded.length > 8192 || encoded !== JSON.stringify(value)) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Private object metadata is invalid");
  }
  return safe;
}
function mimeMatchesFormat(mime, format) {
  if (!mime || !format) return false;
  if (mime === "video/mp4") return /(^|,)mp4(,|$)|(^|,)mov(,|$)/.test(format);
  if (mime === "video/webm") return /(^|,)matroska(,|$)|(^|,)webm(,|$)/.test(format);
  if (mime === "video/quicktime") return /(^|,)mov(,|$)|(^|,)mp4(,|$)/.test(format);
  return mime.startsWith("video/");
}
function required(value, name) { if (typeof value !== "string" || !value.trim()) throw new WorkerError("INVALID_REQUEST", `${name} is required`); return value.trim(); }
function boundedTimeout(value) { if (!Number.isFinite(value) || value < 1 || value > 120_000) throw new TypeError("timeoutMs must be between 1 and 120000"); return Math.floor(value); }
function httpFailure(status, message) { const error = new WorkerError(status >= 500 ? "PROVIDER_UNAVAILABLE" : "OUTPUT_VALIDATION_FAILED", message, { retryable: status >= 500, details: { stage: "gateway_transport", provider_status: status } }); error.statusCode = status; return error; }
function gatewayError(status, retryAfter) {
  const [code, retryable] = status === 401 || status === 403 ? ["PROVIDER_REJECTED", false] : status === 429 ? ["RATE_LIMITED", true] : status === 408 ? ["PROVIDER_TIMEOUT", true] : status >= 500 ? ["PROVIDER_UNAVAILABLE", true] : ["INVALID_REQUEST", false];
  const details = { stage: "gateway_transport", provider_status: status };
  if (retryAfter && /^\d{1,6}$/.test(retryAfter)) details.retry_after_seconds = Number(retryAfter);
  const error = new WorkerError(code, "Gateway request failed", { retryable, details }); error.statusCode = status; return error;
}
function validateGatewayVideoInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new WorkerError("INVALID_REQUEST", "Gateway video request is invalid");
  for (const [field, maximum] of [["request_id", 256], ["idempotency_key", 256], ["model", 128], ["prompt", 16_384]]) {
    const value = input[field];
    if (typeof value !== "string" || value.trim() === "" || value.length > maximum) throw new WorkerError("INVALID_REQUEST", `Gateway video ${field} is invalid`);
  }
  if (!Number.isInteger(input.num_frames) || input.num_frames < 1 || input.num_frames > 36_000) throw new WorkerError("INVALID_REQUEST", "Gateway video num_frames is invalid");
  if (!Number.isInteger(input.frame_rate) || input.frame_rate < 1 || input.frame_rate > 120) throw new WorkerError("INVALID_REQUEST", "Gateway video frame_rate is invalid");
  if (input.image !== undefined && (typeof input.image !== "string" || input.image.length > 4096)) throw new WorkerError("INVALID_REQUEST", "Gateway video image is invalid");
  if (!input.extra_body || typeof input.extra_body !== "object" || Array.isArray(input.extra_body) || Object.keys(input.extra_body).some((key) => key !== "image")) throw new WorkerError("INVALID_REQUEST", "Gateway video extra_body is invalid");
  if (!input.metadata || typeof input.metadata !== "object" || Array.isArray(input.metadata) || Object.keys(input.metadata).some((key) => !["seconds", "size"].includes(key)) || !Number.isInteger(input.metadata.seconds) || input.metadata.seconds < 1) throw new WorkerError("INVALID_REQUEST", "Gateway video metadata is invalid");
}
async function readGatewayResponse(response, maximum) {
  const declared = response.headers?.get?.("content-length");
  if (declared !== null && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maximum)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Gateway response exceeds the size limit");
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text) > maximum) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Gateway response exceeds the size limit");
    return text;
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > maximum) { response.body.cancel?.().catch?.(() => {}); throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Gateway response exceeds the size limit"); }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function cryptoRandomId() { return createHash("sha256").update(String(Date.now()) + Math.random()).digest("hex").slice(0, 24); }
function receiptJobId(key) { return typeof key === "string" && key.startsWith("provider-result:") ? key.slice("provider-result:".length) : null; }
function runMediaTool(command, args, body, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const output = []; const errors = []; let size = 0; let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    const succeed = (value) => { if (!settled) { settled = true; resolve(value); } };
    const abort = () => child.kill("SIGKILL"); signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => { size += chunk.length; if (size > 1024 * 1024) child.kill("SIGKILL"); else output.push(chunk); });
    child.stderr.on("data", (chunk) => { if (Buffer.concat(errors).length < 4096) errors.push(chunk); });
    child.stdin.once("error", (error) => {
      if (error?.code === "EPIPE") return;
      child.kill("SIGKILL");
      fail(new WorkerError("DEPENDENCY_UNAVAILABLE", "Media validation input failed", { retryable: true }));
    });
    child.once("error", () => fail(new WorkerError("DEPENDENCY_UNAVAILABLE", "Media validation tool is unavailable", { retryable: true })));
    child.once("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) fail(Object.assign(new Error("media validation aborted"), { name: "AbortError" }));
      else if (code !== 0) fail(new WorkerError("OUTPUT_VALIDATION_FAILED", "Media decode validation failed"));
      else succeed(Buffer.concat(output).toString("utf8"));
    });
    child.stdin.end(body);
  });
}
export function assertPublicProviderUrl(value) { return assertDownloadUrl(value).toString(); }
export function isPublicAddress(host) {
  const value = String(host).replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (["localhost", "localhost.", "local"].includes(value) || value.endsWith(".localhost") || value.endsWith(".local")) return false;
  const version = isIP(value);
  if (version === 4) {
    const n = value.split(".").reduce((a, x) => ((a << 8) | Number(x)) >>> 0, 0);
    const ranges = [[0, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24], [0xc0a80000, 16], [0xc0586300, 24], [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24], [0xc0586300, 24], [0xe0000000, 4], [0xf0000000, 4]];
    return !ranges.some(([net, prefix]) => (n & ((0xffffffff << (32 - prefix)) >>> 0)) === (net & ((0xffffffff << (32 - prefix)) >>> 0)));
  }
  if (version === 0) return true;
  if (version !== 6) return false;
  const expanded = expandIpv6(value); if (expanded === null) return false;
  const first = Number(expanded >> 112n);
  if (first < 0x2000 || first > 0x3fff) return false;
  return ![["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3ffe::", 16], ["3fff::", 20]]
    .some(([network, prefix]) => inIpv6Cidr(expanded, expandIpv6(network), prefix));
}
function isLoopbackHost(host) { return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"; }
function expandIpv6(value) {
  const parts = value.split("::"); if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : []; const right = parts[1] ? parts[1].split(":") : [];
  if (left.some((part) => !/^[0-9a-f]{1,4}$/.test(part)) || right.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const words = parts.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : [...left, ...right];
  if (words.length !== 8) return null;
  return words.reduce((result, word) => (result << 16n) | BigInt(`0x${word}`), 0n);
}
function inIpv6Cidr(value, network, prefix) { return value >> BigInt(128 - prefix) === network >> BigInt(128 - prefix); }

export { validateMediaBytes };
