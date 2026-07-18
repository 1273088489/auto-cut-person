import { redactString, sanitize, sanitizeErrorContract } from "../../contracts/security/v1/sanitizer.mjs";

const STATUS_CODE_MAP = new Map([
  [400, ["INVALID_REQUEST", false]],
  [408, ["PROVIDER_TIMEOUT", true]],
  [409, ["PROVIDER_UNAVAILABLE", true]],
  [425, ["PROVIDER_UNAVAILABLE", true]],
  [429, ["RATE_LIMITED", true]]
]);

export class WorkerError extends Error {
  constructor(code, message, { retryable = false, details = {}, cause } = {}) {
    super(redactString(typeof message === "string" ? message : "Unexpected worker failure", 500), { cause });
    this.name = "WorkerError";
    this.code = code;
    this.retryable = retryable;
    const safeDetails = sanitize(details);
    this.details = Object.freeze(isPlainObject(safeDetails) ? safeDetails : {});
  }

  toContract() {
    return sanitizeErrorContract({
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(Object.keys(this.details).length > 0 ? { details: { ...this.details } } : {})
    });
  }
}

export function classifyFailure(error, { stage = "provider", statusCode } = {}) {
  if (isWorkerError(error)) return error;
  const effectiveStatus = statusCode ?? safeErrorField(error, "statusCode") ?? safeErrorField(error, "status");
  if (effectiveStatus === 401 || effectiveStatus === 403) {
    const retryable = safeErrorField(error, "retryable") === true;
    return new WorkerError(retryable ? "PROVIDER_UNAVAILABLE" : "PROVIDER_REJECTED", "Provider request was rejected", {
      retryable,
      details: { stage, provider_status: effectiveStatus }
    });
  }
  const mapped = STATUS_CODE_MAP.get(effectiveStatus);
  if (mapped) {
    return new WorkerError(mapped[0], safeMessage(error, "Provider request failed"), {
      retryable: mapped[1],
      details: { stage, provider_status: effectiveStatus }
    });
  }
  if (Number.isInteger(effectiveStatus) && effectiveStatus >= 500) {
    return new WorkerError("PROVIDER_UNAVAILABLE", safeMessage(error, "Provider is unavailable"), {
      retryable: true,
      details: { stage, provider_status: effectiveStatus }
    });
  }
  if (safeErrorField(error, "code") === "ETIMEDOUT" || safeErrorField(error, "name") === "TimeoutError") {
    return new WorkerError("PROVIDER_TIMEOUT", "Provider operation timed out", {
      retryable: true,
      details: { stage }
    });
  }
  return new WorkerError("INTERNAL_ERROR", safeMessage(error, "Unexpected worker failure"), {
    retryable: false,
    details: { stage }
  });
}

export function providerReportedFailure(error = {}) {
  const retryable = safeErrorField(error, "retryable") === true;
  return new WorkerError(
    retryable ? "PROVIDER_UNAVAILABLE" : "PROVIDER_REJECTED",
    safeMessage(error, retryable ? "Provider failed temporarily" : "Provider rejected the request"),
    { retryable, details: { stage: "provider_result" } }
  );
}

export function downloadFailure(error) {
  return new WorkerError("PROVIDER_UNAVAILABLE", "Provider output could not be persisted", {
    retryable: true,
    details: { stage: "output_download" },
    cause: error
  });
}

function safeMessage(error, fallback) {
  const message = safeErrorField(error, "message");
  return redactString(typeof message === "string" ? message : fallback, 500);
}

function safeErrorField(error, field) {
  if (!error || typeof error !== "object") return undefined;
  try {
    let target = error;
    while (target && target !== Object.prototype) {
      const descriptor = Object.getOwnPropertyDescriptor(target, field);
      if (descriptor) return "value" in descriptor ? descriptor.value : undefined;
      target = Object.getPrototypeOf(target);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isWorkerError(error) {
  try {
    return error instanceof WorkerError;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
