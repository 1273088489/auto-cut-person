import { createHmac, timingSafeEqual } from "node:crypto";
import { Provider } from "./provider.js";
import { WorkerError } from "./errors.js";
import { redactString, sanitize } from "../../contracts/security/v1/sanitizer.mjs";

const STATUS_MAP = Object.freeze({
  queued: "queued",
  in_progress: "in_progress",
  processing: "in_progress",
  running: "in_progress",
  // Provider completion means output is available, not product success. The
  // worker publishes succeeded only after validation, private persistence,
  // and a committed receipt.
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled"
});

export class AgnesVideoProvider extends Provider {
  constructor({ transport, webhookSecret, requireWebhookSecurity = true, clock = () => Date.now(), replayWindowMs = 300_000, nonceStore = new Set(), maxNonceEntries = 10_000 } = {}) {
    super();
    if (!transport) throw new TypeError("transport is required");
    if (typeof webhookSecret !== "string" || webhookSecret.length === 0) {
      throw new TypeError("webhookSecret is required");
    }
    this.transport = transport;
    this.webhookSecret = webhookSecret;
    this.requireWebhookSecurity = requireWebhookSecurity;
    this.clock = clock;
    this.replayWindowMs = replayWindowMs;
    this.nonceStore = nonceStore;
    this.maxNonceEntries = maxNonceEntries;
  }

  async submit(request, { signal } = {}) {
    if (request.kind !== "video" || request.model !== "agnes-video-v2.0") {
      throw new WorkerError("UNSUPPORTED_CAPABILITY", "Agnes Video accepts video requests only");
    }
    const seconds = positiveInteger(request.seconds ?? request.duration_seconds, "seconds", 300);
    const frameRate = positiveInteger(request.frame_rate ?? 24, "frame_rate", 120);
    const numFrames = positiveInteger(request.num_frames ?? seconds * frameRate, "num_frames", 36_000);
    if (numFrames !== seconds * frameRate) throw new WorkerError("INVALID_REQUEST", "num_frames must match seconds and frame_rate");
    const image = request.image ?? request.image_url ?? null;
    const response = await this.transport.submit({
      request_id: request.request_id,
      idempotency_key: request.idempotency_key,
      model: request.model,
      prompt: request.prompt,
      num_frames: numFrames,
      frame_rate: frameRate,
      ...(image ? { image } : {}),
      extra_body: { ...(request.extra_body ?? {}), ...(image ? { image } : {}) },
      metadata: { ...(request.metadata ?? {}), seconds, ...(request.size ? { size: request.size } : {}) }
    }, { signal });
    const taskId = requiredString(dataField(response, "task_id"), "task_id");
    const videoId = requiredString(dataField(response, "video_id"), "video_id");
    return { externalJobId: taskId, taskId, videoId };
  }

  async status(reference, { signal } = {}) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`, { signal });
    const raw = normalizeStatus(firstDataField(response, ["status", "state"]));
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported video state");
    if (state === "failed") return { state, error: normalizeProviderError(dataField(response, "error")) };
    return { state };
  }

  async result(reference, { signal } = {}) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = typeof this.transport.result === "function"
      ? await this.transport.result(videoId, { signal })
      : await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`, { signal });
    const raw = normalizeStatus(firstDataField(response, ["status", "state"]));
    if (STATUS_MAP[raw] !== "completed") {
      throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result is not complete");
    }
    const rawMetadata = dataField(response, "metadata");
    const metadata = sanitizeMetadata(rawMetadata);
    const temporaryUrl = validateTemporaryUrl(firstDataField(response, ["result_url", "video_url", "url"]) ?? dataField(rawMetadata, "url"));
    const mimeType = dataField(response, "mime_type");
    return {
      temporaryUrl,
      mimeType: typeof mimeType === "string" ? mimeType : "video/mp4",
      metadata
    };
  }

  async cancel(reference, { signal } = {}) {
    const taskId = requiredString(reference?.taskId, "task_id");
    const response = await this.transport.cancel({ task_id: taskId, video_id: requiredString(reference?.videoId, "video_id") }, { signal });
    const state = STATUS_MAP[normalizeStatus(dataField(response, "status"))];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported cancellation state");
    return { state };
  }

  async verifyWebhook(rawBody, headers = {}) {
    if (!Buffer.isBuffer(rawBody)) throw new WorkerError("INVALID_REQUEST", "Webhook raw body must be a Buffer");
    if (rawBody.byteLength === 0 || rawBody.byteLength > 1024 * 1024) throw new WorkerError("INVALID_REQUEST", "Webhook body size is invalid");
    const signature = header(headers, "x-agnes-signature");
    if (typeof signature !== "string" || !signature.startsWith("sha256=")) {
      throw new WorkerError("AUTHENTICATION_FAILED", "Webhook signature is missing or invalid");
    }
    const expected = `sha256=${createHmac("sha256", this.webhookSecret).update(rawBody).digest("hex")}`;
    if (!constantTimeEqual(signature, expected)) {
      throw new WorkerError("AUTHENTICATION_FAILED", "Webhook signature is missing or invalid");
    }
    const timestamp = header(headers, "x-agnes-timestamp");
    const nonce = header(headers, "x-agnes-nonce");
    if (this.requireWebhookSecurity) {
      const numericTimestamp = Number(timestamp);
      if (!Number.isFinite(numericTimestamp) || Math.abs(this.clock() - numericTimestamp * 1000) > this.replayWindowMs ||
          typeof nonce !== "string" || nonce.length < 8 || nonce.length > 256 || this.nonceStore.has(nonce)) {
        throw new WorkerError("AUTHENTICATION_FAILED", "Webhook timestamp or nonce is invalid");
      }
    }
    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (error) {
      throw new WorkerError("INVALID_REQUEST", "Webhook body is not valid JSON", { cause: error });
    }
    const raw = normalizeStatus(firstDataField(payload, ["status", "state"]));
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Webhook has an unsupported state");
    const event = {
      provider: "agnes",
      eventId: requiredString(dataField(payload, "event_id"), "event_id"),
      ...(this.requireWebhookSecurity ? { nonce, timestamp: Number(timestamp) } : {}),
      externalJobId: requiredString(dataField(payload, "task_id"), "task_id"),
      videoId: requiredString(dataField(payload, "video_id"), "video_id"),
      state,
      ...(state === "failed" ? { error: normalizeProviderError(dataField(payload, "error")) } : {})
    };
    if (this.requireWebhookSecurity) {
      if (this.nonceStore.size >= this.maxNonceEntries) {
        throw new WorkerError("PROVIDER_UNAVAILABLE", "Webhook replay cache capacity was reached", { retryable: true });
      }
      this.nonceStore.add(nonce);
    }
    return event;
  }
}

function positiveInteger(value, field, maximum) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new WorkerError("INVALID_REQUEST", `${field} is invalid`);
  return value;
}

function normalizeStatus(value) {
  return typeof value === "string" ? value.trim().toLowerCase().replaceAll(/[-\s]+/g, "_") : "";
}

function requiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", `Provider response is missing ${field}`);
  }
  return value.trim();
}

function validateTemporaryUrl(value) {
  if (typeof value !== "string") throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Completed video has no result URL");
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Completed video result URL is invalid", { cause: error });
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Completed video result URL must be credential-free HTTPS");
  }
  return value;
}

function normalizeProviderError(error = {}) {
  const source = providerErrorFields(error);
  const rawMessage = dataValue(source.message);
  const rawCode = dataValue(source.code);
  const retryable = dataValue(source.retryable) === true ||
    (typeof rawCode === "string" && ["provider_timeout", "rate_limited", "unavailable"].includes(rawCode));
  return {
    message: redactString(typeof rawMessage === "string" ? rawMessage : "Provider video generation failed", 500),
    retryable
  };
}

function sanitizeMetadata(metadata) {
  const safe = sanitize(metadata);
  if (!isPlainObject(safe)) return {};
  const allowed = new Set(["width", "height", "duration_seconds", "fps", "codec"]);
  return Object.fromEntries(Object.entries(safe).filter(([key, value]) => allowed.has(key) && ["string", "number", "boolean"].includes(typeof value)));
}

function header(headers, name) {
  try {
    if (!isPlainObject(headers)) return undefined;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(headers))) {
      if (key.toLowerCase() === name) return dataValue(descriptor);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function constantTimeEqual(actual, expected) {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function dataValue(descriptor) {
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function providerErrorFields(value) {
  try {
    return isPlainObject(value) ? Object.getOwnPropertyDescriptors(value) : {};
  } catch {
    return {};
  }
}

function dataField(value, field) {
  if (!value || typeof value !== "object") return undefined;
  try {
    return dataValue(Object.getOwnPropertyDescriptor(value, field));
  } catch {
    return undefined;
  }
}

function firstDataField(value, fields) {
  for (const field of fields) {
    const result = dataField(value, field);
    if (result !== undefined && result !== null) return result;
  }
  return undefined;
}
