const STATUS_CODE_MAP = new Map([
  [400, ["INVALID_REQUEST", false]],
  [401, ["AUTHENTICATION_FAILED", false]],
  [403, ["PERMISSION_DENIED", false]],
  [408, ["PROVIDER_TIMEOUT", true]],
  [409, ["PROVIDER_UNAVAILABLE", true]],
  [425, ["PROVIDER_UNAVAILABLE", true]],
  [429, ["RATE_LIMITED", true]]
]);

export class WorkerError extends Error {
  constructor(code, message, { retryable = false, details = {}, cause } = {}) {
    super(message, { cause });
    this.name = "WorkerError";
    this.code = code;
    this.retryable = retryable;
    this.details = Object.freeze({ ...details });
  }

  toContract() {
    return {
      code: this.code,
      message: this.message.slice(0, 500),
      retryable: this.retryable,
      ...(Object.keys(this.details).length > 0 ? { details: { ...this.details } } : {})
    };
  }
}

export function classifyFailure(error, { stage = "provider", statusCode } = {}) {
  if (error instanceof WorkerError) return error;
  const effectiveStatus = statusCode ?? error?.statusCode ?? error?.status;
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
  if (error?.code === "ETIMEDOUT" || error?.name === "TimeoutError") {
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
  const retryable = error.retryable === true;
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
  const message = typeof error?.message === "string" ? error.message : fallback;
  return message.replace(/https?:\/\/\S+/gi, "[redacted-url]").slice(0, 500);
}
