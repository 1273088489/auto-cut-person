import { createHmac, timingSafeEqual } from "node:crypto";
import { Provider } from "./provider.js";
import { WorkerError } from "./errors.js";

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
  constructor({ transport, webhookSecret } = {}) {
    super();
    if (!transport) throw new TypeError("transport is required");
    if (typeof webhookSecret !== "string" || webhookSecret.length === 0) {
      throw new TypeError("webhookSecret is required");
    }
    this.transport = transport;
    this.webhookSecret = webhookSecret;
  }

  async submit(request) {
    if (request.kind !== "video") {
      throw new WorkerError("UNSUPPORTED_CAPABILITY", "Agnes Video accepts video requests only");
    }
    const response = await this.transport.submit({
      model: request.model,
      prompt: request.prompt,
      duration: request.duration_seconds,
      aspect_ratio: request.aspect_ratio,
      inputs: request.inputs ?? [],
      options: request.options ?? {}
    });
    const taskId = requiredString(response?.task_id, "task_id");
    const videoId = requiredString(response?.video_id, "video_id");
    return { externalJobId: taskId, taskId, videoId };
  }

  async status(reference) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`);
    const raw = normalizeStatus(response?.status ?? response?.state);
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported video state");
    if (state === "failed") return { state, error: normalizeProviderError(response?.error) };
    return { state };
  }

  async result(reference) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`);
    const raw = normalizeStatus(response?.status ?? response?.state);
    if (STATUS_MAP[raw] !== "completed") {
      throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result is not complete");
    }
    const temporaryUrl = validateTemporaryUrl(response?.result_url ?? response?.video_url ?? response?.url);
    return {
      temporaryUrl,
      mimeType: typeof response?.mime_type === "string" ? response.mime_type : "video/mp4",
      metadata: sanitizeMetadata(response?.metadata)
    };
  }

  async cancel(reference) {
    const taskId = requiredString(reference?.taskId, "task_id");
    const response = await this.transport.cancel({ task_id: taskId });
    return { state: STATUS_MAP[response?.status] ?? "cancelled" };
  }

  async verifyWebhook(rawBody, headers = {}) {
    if (!Buffer.isBuffer(rawBody)) throw new WorkerError("INVALID_REQUEST", "Webhook raw body must be a Buffer");
    const signature = header(headers, "x-agnes-signature");
    if (typeof signature !== "string" || !signature.startsWith("sha256=")) {
      throw new WorkerError("AUTHENTICATION_FAILED", "Webhook signature is missing or invalid");
    }
    const expected = `sha256=${createHmac("sha256", this.webhookSecret).update(rawBody).digest("hex")}`;
    if (!constantTimeEqual(signature, expected)) {
      throw new WorkerError("AUTHENTICATION_FAILED", "Webhook signature is missing or invalid");
    }
    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (error) {
      throw new WorkerError("INVALID_REQUEST", "Webhook body is not valid JSON", { cause: error });
    }
    const raw = normalizeStatus(payload.status ?? payload.state);
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Webhook has an unsupported state");
    return {
      eventId: requiredString(payload.event_id, "event_id"),
      externalJobId: requiredString(payload.task_id, "task_id"),
      videoId: requiredString(payload.video_id, "video_id"),
      state,
      ...(state === "failed" ? { error: normalizeProviderError(payload.error) } : {})
    };
  }
}

function normalizeStatus(value) {
  return String(value ?? "").trim().toLowerCase().replaceAll(/[-\s]+/g, "_");
}

function requiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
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
  return {
    message: typeof error.message === "string" ? error.message.slice(0, 500) : "Provider video generation failed",
    retryable: error.retryable === true || ["provider_timeout", "rate_limited", "unavailable"].includes(error.code)
  };
}

function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value)));
}

function header(headers, name) {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

function constantTimeEqual(actual, expected) {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
