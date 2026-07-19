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
  constructor({ transport, webhookSecret } = {}) {
    super();
    if (!transport) throw new TypeError("transport is required");
    if (typeof webhookSecret !== "string" || webhookSecret.length === 0) {
      throw new TypeError("webhookSecret is required");
    }
    this.transport = transport;
    this.webhookSecret = webhookSecret;
  }

  async submit(request, { signal } = {}) {
    if (request.kind !== "video") {
      throw new WorkerError("UNSUPPORTED_CAPABILITY", "Agnes Video accepts video requests only");
    }
    const response = await this.transport.submit({
      request_id: request.request_id,
      idempotency_key: request.idempotency_key,
      model: request.model,
      prompt: request.prompt,
      duration: request.duration_seconds,
      aspect_ratio: request.aspect_ratio,
      inputs: request.inputs ?? [],
      options: request.options ?? {},
      signal
    });
    const taskId = requiredString(dataField(response, "task_id"), "task_id");
    const videoId = requiredString(dataField(response, "video_id"), "video_id");
    return { externalJobId: taskId, taskId, videoId };
  }

  async status(reference) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`);
    const raw = normalizeStatus(firstDataField(response, ["status", "state"]));
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported video state");
    if (state === "failed") return { state, error: normalizeProviderError(dataField(response, "error")) };
    return { state };
  }

  async result(reference) {
    const videoId = requiredString(reference?.videoId, "video_id");
    const response = await this.transport.poll(`/agnesapi?video_id=${encodeURIComponent(videoId)}`);
    const raw = normalizeStatus(firstDataField(response, ["status", "state"]));
    if (STATUS_MAP[raw] !== "completed") {
      throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider result is not complete");
    }
    const temporaryUrl = validateTemporaryUrl(firstDataField(response, ["result_url", "video_url", "url"]));
    const mimeType = dataField(response, "mime_type");
    return {
      temporaryUrl,
      mimeType: typeof mimeType === "string" ? mimeType : "video/mp4",
      metadata: sanitizeMetadata(dataField(response, "metadata"))
    };
  }

  async cancel(reference) {
    const taskId = requiredString(reference?.taskId, "task_id");
    const response = await this.transport.cancel({ task_id: taskId });
    const state = STATUS_MAP[normalizeStatus(dataField(response, "status"))];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Provider returned an unsupported cancellation state");
    return { state };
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
    const raw = normalizeStatus(firstDataField(payload, ["status", "state"]));
    const state = STATUS_MAP[raw];
    if (!state) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "Webhook has an unsupported state");
    return {
      provider: "agnes",
      eventId: requiredString(dataField(payload, "event_id"), "event_id"),
      externalJobId: requiredString(dataField(payload, "task_id"), "task_id"),
      videoId: requiredString(dataField(payload, "video_id"), "video_id"),
      state,
      ...(state === "failed" ? { error: normalizeProviderError(dataField(payload, "error")) } : {})
    };
  }
}

function normalizeStatus(value) {
  return typeof value === "string" ? value.trim().toLowerCase().replaceAll(/[-\s]+/g, "_") : "";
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
