import { ControlPlaneTaskLeasePort } from "./control-plane-port.js";

const MAX_RESPONSE_BYTES = 1024 * 1024;

export class HttpControlPlaneTaskLeasePort extends ControlPlaneTaskLeasePort {
  constructor({ baseUrl, bearerToken, workspaceId = null, workerId, timeoutMs = 10_000, fetchImpl = globalThis.fetch, allowInsecureHttp = false } = {}) {
    super();
    let origin;
    try { origin = new URL(baseUrl); } catch { throw new TypeError("Control Plane baseUrl is invalid"); }
    const host = origin.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const localHttp = allowInsecureHttp && origin.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1" || !host.includes("."));
    if ((origin.protocol !== "https:" && !localHttp) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      throw new TypeError("Control Plane baseUrl must be a credential-free origin");
    }
    this.baseUrl = origin.toString().replace(/\/$/, "");
    this.bearerToken = required(bearerToken, "bearerToken");
    this.workspaceId = workspaceId === null ? null : identifier(workspaceId, "workspaceId");
    this.workerId = identifier(workerId, "workerId");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new TypeError("timeoutMs is invalid");
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async claimTask({ workerId, leaseSeconds = 60, taskType } = {}) {
    this.#assertWorker(workerId);
    if (taskType !== "generation") throw new TypeError("taskType must be generation");
    const path = this.workspaceId === null
      ? "/internal/v1/task-leases/claim"
      : `/internal/v1/workspaces/${encodeURIComponent(this.workspaceId)}/task-leases/claim`;
    const payload = await this.#post(path, {
      capability: "generation",
      lease_seconds: leaseSeconds
    });
    if (payload === null) return null;
    const task = taskFromDto(payload);
    if ((this.workspaceId !== null && task.workspaceId !== this.workspaceId) || task.leaseOwner !== this.workerId || task.type !== "generation") {
      throw new Error("Control Plane returned a task outside the trusted generation scope");
    }
    return task;
  }

  async renewTaskLease(input = {}) {
    const workspaceId = this.#assertLease(input);
    const payload = await this.#post(this.#leasePath(workspaceId, input.taskId, "renew"), {
      lease_token: required(input.leaseToken, "leaseToken"),
      lease_seconds: input.leaseSeconds ?? 60
    });
    return {
      leaseToken: required(payload?.lease_token, "lease_token"),
      leaseExpiresAt: required(payload?.lease_expires_at, "lease_expires_at")
    };
  }

  async completeTaskLease(input = {}) {
    const workspaceId = this.#assertLease(input);
    const state = input.state;
    if (!["succeeded", "failed", "cancelled", "expired"].includes(state)) throw new TypeError("state is invalid");
    return this.#post(this.#leasePath(workspaceId, input.taskId, "complete"), {
      lease_token: required(input.leaseToken, "leaseToken"),
      state,
      ...(state === "succeeded" ? { result: input.result ?? null } : { error: input.error ?? null })
    });
  }

  #leasePath(workspaceId, taskId, operation) {
    return `/internal/v1/workspaces/${encodeURIComponent(workspaceId)}/task-leases/${encodeURIComponent(identifier(taskId, "taskId"))}/${operation}`;
  }

  #assertLease(input) {
    this.#assertWorker(input.workerId);
    const workspaceId = identifier(input.workspaceId, "workspaceId");
    if (this.workspaceId !== null && workspaceId !== this.workspaceId) throw new TypeError("workspaceId does not match the configured workspace");
    return workspaceId;
  }

  #assertWorker(workerId) {
    if (identifier(workerId, "workerId") !== this.workerId) throw new TypeError("workerId does not match the service identity");
  }

  async #post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(this.baseUrl + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.bearerToken}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal
      });
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("Control Plane response exceeds the size limit");
      if (!response.ok) {
        const error = new Error(`Control Plane lease operation failed with status ${response.status}`);
        error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw error;
      }
      try { return JSON.parse(text); } catch { throw new Error("Control Plane returned invalid JSON"); }
    } catch (error) {
      if (error?.name === "AbortError") throw retryableError("Control Plane lease operation timed out");
      if (error instanceof TypeError) throw retryableError("Control Plane lease dependency is unavailable");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function retryableError(message) {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

function taskFromDto(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Control Plane returned an invalid task lease");
  return {
    id: identifier(value.id, "id"),
    workspaceId: identifier(value.workspace_id, "workspace_id"),
    projectId: value.project_id ?? null,
    revisionId: value.revision_id ?? null,
    type: required(value.type, "type"),
    input: value.input,
    timeoutSeconds: positiveInteger(value.timeout_seconds, "timeout_seconds"),
    createdAt: required(value.created_at, "created_at"),
    leaseOwner: identifier(value.lease_owner, "lease_owner"),
    leaseToken: required(value.lease_token, "lease_token"),
    leaseExpiresAt: required(value.lease_expires_at, "lease_expires_at")
  };
}

function required(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value;
}

function identifier(value, name) {
  const result = required(value, name);
  if (!/^[A-Za-z0-9._:-]+$/.test(result) || result.length > 128) throw new TypeError(`${name} is invalid`);
  return result;
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} is invalid`);
  return value;
}
