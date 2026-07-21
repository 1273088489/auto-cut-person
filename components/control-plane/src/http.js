import { randomUUID } from "node:crypto";
import { createServer as createNodeServer } from "node:http";
import {
  ApprovalRequiredError,
  ConflictError,
  ControlPlane,
  DependencyUnavailableError,
  IdempotencyConflictError,
  ResourceNotFoundError,
  StaleRevisionError,
  TaskNotCancellableError,
  UnauthorizedError,
  ValidationError
} from "./index.js";
import { SANITIZER_POLICY, redactString, sanitizeErrorContract } from "../../contracts/security/v1/sanitizer.mjs";

const ROLES = new Set(["owner", "admin", "member", "viewer", "worker"]);
const SUBJECT_TYPES = new Set(["user", "service"]);
const READ_ROLES = new Set(["owner", "admin", "member", "viewer"]);
const WRITE_ROLES = new Set(["owner", "admin", "member"]);
const ELEVATED_ROLES = new Set(["owner", "admin"]);
const FORBIDDEN_IDENTITY_KEYS = new Set(["actor", "actorid", "userid", "subject", "subjectid", "principal"]);
const FORBIDDEN_IDENTITY_HEADERS = new Set(["x-actor-id", "x-user-id", "x-subject-id"]);
const FORBIDDEN_PUBLIC_DATA_KEYS = new Set([
  "objectkey",
  "idempotencykey",
  "requestfingerprint",
  "statusreference",
  "providercredentials",
  "providerheaders",
  "providerpayload",
  "providerresponse",
  "rawproviderresponse",
  "signedproviderurl"
]);
const SENSITIVE_PUBLIC_DATA_KEYS = new Set(SANITIZER_POLICY.sensitive_keys);
const SENSITIVE_PUBLIC_DATA_SUFFIXES = [...SENSITIVE_PUBLIC_DATA_KEYS].filter((key) => key !== "key");
const PUBLIC_HEADER_CONTAINERS = new Set(SANITIZER_POLICY.header_container_keys);
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const MAX_SHUTDOWN_TIMEOUT_MS = 60_000;
const JSON_LIMITS = Object.freeze({ maxDepth: 16, maxNodes: 4096, maxArrayItems: 256, maxObjectKeys: 128, maxStringLength: 100_000 });
const WEB_RUNTIME_METHODS = Object.freeze([
  "listAssets", "completeAssetUpload", "abortAssetUpload", "getTaskInWorkspace", "retryTask",
  "listApprovals", "getApproval", "listExports", "getExport", "getExportStatus"
]);

class ApiError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function createHttpService({
  controlPlane = new ControlPlane(),
  verifyBearer,
  host = "127.0.0.1",
  port = 3000,
  bodyLimitBytes = DEFAULT_BODY_LIMIT,
  shutdownTimeoutMs = 10_000
} = {}) {
  if (typeof verifyBearer !== "function") throw new TypeError("verifyBearer must be an injected function");
  if (!Number.isInteger(bodyLimitBytes) || bodyLimitBytes < 1) throw new TypeError("bodyLimitBytes must be a positive integer");
  if (!Number.isInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1 || shutdownTimeoutMs > MAX_SHUTDOWN_TIMEOUT_MS) {
    throw new TypeError(`shutdownTimeoutMs must be between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS}`);
  }

  let listening = false;
  let stopping = false;
  let activeRequests = 0;
  let stopPromise = null;
  const drainWaiters = new Set();

  const readiness = () => {
    const durable = typeof controlPlane.isReady === "function";
    const repositoryReady = durable ? controlPlane.isReady() : true;
    const webRuntimeReady = WEB_RUNTIME_METHODS.every((method) => typeof controlPlane[method] === "function");
    const ready = listening && !stopping && repositoryReady && (!durable || webRuntimeReady);
    return {
      status: ready ? "ready" : "not_ready",
      dependencies: {
        http_listener: listening && !stopping ? "ready" : "not_ready",
        [durable ? "postgresql_repository" : "in_memory_repository"]: repositoryReady ? "ready" : "not_ready",
        ...(durable ? { web_runtime_contract: webRuntimeReady ? "ready" : "not_ready" } : {})
      }
    };
  };

  const server = createNodeServer({
    maxHeaderSize: 16 * 1024,
    requestTimeout: 15_000,
    headersTimeout: 5_000,
    keepAliveTimeout: 5_000
  }, async (request, response) => {
    activeRequests += 1;
    const requestId = randomUUID();
    response.setHeader("X-Request-Id", requestId);
    try {
      await dispatch({ request, response, controlPlane, verifyBearer, bodyLimitBytes, readiness });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        try {
          sendError(response, error);
        } catch {
          try {
            sendJson(response, 500, {
              error: { code: "INTERNAL_ERROR", message: "Unexpected component failure", retryable: false }
            });
          } catch {
            response.destroy();
          }
        }
      } else if (!response.destroyed) response.destroy();
    } finally {
      activeRequests -= 1;
      if (activeRequests === 0) {
        for (const resolve of drainWaiters) resolve();
        drainWaiters.clear();
      }
    }
  });

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  server.maxHeadersCount = 100;

  const stop = ({ timeoutMs = shutdownTimeoutMs } = {}) => {
    if (stopPromise) return stopPromise;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_SHUTDOWN_TIMEOUT_MS) {
      return Promise.reject(new TypeError(`timeoutMs must be between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS}`));
    }
    stopPromise = (async () => {
      stopping = true;
      listening = false;
      if (server.listening) {
        let closeCompleted = false;
        const closePromise = new Promise((resolve) => {
          server.close(() => {
            closeCompleted = true;
            resolve();
          });
        });
        server.closeIdleConnections?.();
        const drainPromise = activeRequests === 0
          ? Promise.resolve()
          : new Promise((resolve) => drainWaiters.add(resolve));

        const completed = await Promise.race([
          Promise.all([closePromise, drainPromise]).then(() => true),
          delay(timeoutMs).then(() => false)
        ]);
        if (!completed) {
          server.closeAllConnections?.();
          if (!closeCompleted) await Promise.race([closePromise, delay(100)]);
        }
      }
      await controlPlane.close?.();
    })();
    return stopPromise;
  };

  return Object.freeze({
    controlPlane,
    readiness,
    address: () => server.address(),
    async start() {
      if (listening) return server.address();
      if (stopping) throw new Error("service is stopping");
      await controlPlane.start?.();
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, host);
        });
      } catch (error) {
        await controlPlane.close?.().catch(() => {});
        throw error;
      }
      listening = true;
      return server.address();
    },
    stop
  });
}

async function dispatch(context) {
  const { request, response, readiness } = context;
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://control-plane.invalid");

  if (method === "GET" && url.pathname === "/healthz") {
    rejectRequestIdentityInputs(request, url);
    return sendJson(response, 200, { status: "ok" });
  }
  if (method === "GET" && url.pathname === "/readyz") {
    rejectRequestIdentityInputs(request, url);
    await context.controlPlane.checkHealth?.();
    const body = readiness();
    return sendJson(response, body.status === "ready" ? 200 : 503, body);
  }
  const principal = await authenticate(request, context.verifyBearer);
  rejectRequestIdentityInputs(request, url);
  const actor = Object.freeze({ userId: principal.subject_id });

  if (method === "GET" && url.pathname === "/v1/principal") {
    return sendJson(response, 200, await principalDto(principal, context.controlPlane));
  }

  if (method === "POST" && url.pathname === "/internal/v1/task-leases/claim") {
    requireSubjectType(principal, "service");
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["capability", "lease_seconds"], ["capability"]);
    if (!capabilityAllowed(principal, body.capability)) throw new ApiError(403, "PERMISSION_DENIED", "Permission denied");
    const task = await context.controlPlane.claimTask({
      workerId: principal.subject_id,
      taskType: body.capability,
      workerScope: true,
      leaseSeconds: body.lease_seconds === undefined ? 60 : validateInteger(body.lease_seconds, "lease_seconds", { min: 1, max: 3600 })
    });
    return sendJson(response, 200, task === null ? null : internalTaskLeaseDto(task));
  }

  const internalClaim = matchPath(url.pathname, "/internal/v1/workspaces/:workspaceId/task-leases/claim");
  if (internalClaim && method === "POST") {
    const workspaceId = validateId(internalClaim.workspaceId, "workspaceId");
    await authorizeWorkerService(principal, workspaceId, context.controlPlane);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["capability", "lease_seconds"], ["capability"]);
    if (!capabilityAllowed(principal, body.capability)) throw new ApiError(403, "PERMISSION_DENIED", "Permission denied");
    const task = await context.controlPlane.claimTask({
      workspaceId,
      workerId: principal.subject_id,
      taskType: body.capability,
      leaseSeconds: body.lease_seconds === undefined ? 60 : validateInteger(body.lease_seconds, "lease_seconds", { min: 1, max: 3600 })
    });
    return sendJson(response, 200, task === null ? null : internalTaskLeaseDto(task));
  }

  const internalRenew = matchPath(url.pathname, "/internal/v1/workspaces/:workspaceId/task-leases/:taskId/renew");
  if (internalRenew && method === "POST") {
    const workspaceId = validateId(internalRenew.workspaceId, "workspaceId");
    await authorizeWorkerService(principal, workspaceId, context.controlPlane);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["lease_token", "lease_seconds"], ["lease_token"]);
    const lease = await context.controlPlane.renewTaskLease({
      workspaceId,
      taskId: validateId(internalRenew.taskId, "taskId"),
      workerId: principal.subject_id,
      leaseToken: validateString(body.lease_token, "lease_token", { max: 128 }),
      leaseSeconds: body.lease_seconds === undefined ? 60 : validateInteger(body.lease_seconds, "lease_seconds", { min: 1, max: 3600 })
    });
    return sendJson(response, 200, { lease_token: String(lease.leaseToken), lease_expires_at: lease.leaseExpiresAt });
  }

  const internalComplete = matchPath(url.pathname, "/internal/v1/workspaces/:workspaceId/task-leases/:taskId/complete");
  if (internalComplete && method === "POST") {
    const workspaceId = validateId(internalComplete.workspaceId, "workspaceId");
    await authorizeWorkerService(principal, workspaceId, context.controlPlane);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["lease_token", "state", "result", "error"], ["lease_token", "state"]);
    if (body.result !== undefined && body.error !== undefined) throw invalid("result and error cannot both be supplied");
    const task = await context.controlPlane.completeTaskLease({
      workspaceId,
      taskId: validateId(internalComplete.taskId, "taskId"),
      workerId: principal.subject_id,
      leaseToken: validateString(body.lease_token, "lease_token", { max: 128 }),
      state: validateEnum(body.state, "state", ["succeeded", "failed", "cancelled", "expired"]),
      result: body.result ?? null,
      error: body.error ?? null
    });
    return sendJson(response, 200, { id: task.id, workspace_id: task.workspaceId, type: task.type, state: task.status });
  }

  if (method === "POST" && url.pathname === "/v1/workspaces") {
    requireSubjectType(principal, "user");
    const idempotencyKey = idempotencyHeader(request);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["name"], ["name"]);
    rejectIdentityBody(body);
    const workspace = await context.controlPlane.createWorkspace(actor, {
      name: validateString(body.name, "name", { max: 200 }),
      idempotencyKey
    });
    return sendJson(response, 201, workspaceDto(workspace));
  }

  const workspacePath = matchPath(url.pathname, "/v1/workspaces/:workspaceId");
  if (workspacePath && method === "GET") {
    const workspaceId = validateId(workspacePath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    return sendJson(response, 200, workspaceDto(await context.controlPlane.getWorkspace(actor, workspaceId)));
  }

  const workerMembership = matchPath(url.pathname, "/internal/v1/workspaces/:workspaceId/workers/:workerId");
  if (workerMembership && method === "PUT") {
    const workspaceId = validateId(workerMembership.workspaceId, "workspaceId");
    requireSubjectType(principal, "user");
    await authorizeWorkspace(principal, workspaceId, ELEVATED_ROLES, context.controlPlane);
    await ensureEmptyBody(request);
    const membership = await context.controlPlane.addWorkspaceMember(actor, {
      workspaceId,
      userId: validateId(workerMembership.workerId, "workerId"),
      role: "worker"
    });
    return sendJson(response, 200, {
      workspace_id: membership.workspaceId,
      subject_id: membership.userId,
      role: membership.role
    });
  }

  const projects = matchPath(url.pathname, "/v1/workspaces/:workspaceId/projects");
  if (projects) {
    const workspaceId = validateId(projects.workspaceId, "workspaceId");
    if (method === "GET") {
      await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
      return sendJson(response, 200, listDto((await context.controlPlane.listProjects(actor, workspaceId)).map(projectDto)));
    }
    if (method === "POST") {
      await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
      const idempotencyKey = idempotencyHeader(request);
      const body = await readJson(request, context.bodyLimitBytes);
      validateObject(body, ["name", "description"], ["name"]);
      rejectIdentityBody(body);
      const project = await context.controlPlane.createProject(actor, {
        workspaceId,
        name: validateString(body.name, "name", { max: 200 }),
        description: validateOptionalString(body.description, "description", { max: 2000 }) ?? "",
        idempotencyKey
      });
      return sendJson(response, 201, projectDto(project));
    }
  }

  const revisions = matchPath(url.pathname, "/v1/workspaces/:workspaceId/projects/:projectId/revisions");
  if (revisions) {
    const workspaceId = validateId(revisions.workspaceId, "workspaceId");
    const projectId = validateId(revisions.projectId, "projectId");
    if (method === "GET") {
      await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
      return sendJson(response, 200, listDto((await context.controlPlane.listRevisions(actor, workspaceId, projectId)).map(revisionDto)));
    }
    if (method === "POST") {
      await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
      const idempotencyKey = idempotencyHeader(request);
      const expectedVersion = ifMatchHeader(request);
      const body = await readJson(request, context.bodyLimitBytes);
      validateObject(body, ["manifest"], ["manifest"]);
      rejectIdentityBody(body);
      validatePlainObject(body.manifest, "manifest");
      const revision = await context.controlPlane.createRevision(actor, {
        workspaceId, projectId, manifest: body.manifest, expectedVersion, idempotencyKey
      });
      return sendJson(response, 201, revisionDto(revision));
    }
  }

  const projectPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/projects/:projectId");
  if (projectPath && method === "PUT") {
    const workspaceId = validateId(projectPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const expectedVersion = ifMatchHeader(request);
    if (expectedVersion === null) throw invalid("If-Match is required");
    const idempotencyKey = idempotencyHeader(request);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["description", "brief"], ["description", "brief"]);
    const project = await context.controlPlane.updateProject(actor, { workspaceId, projectId: validateId(projectPath.projectId, "projectId"), expectedVersion, idempotencyKey,
      description: validateString(body.description, "description", { min: 0, max: 2000 }), brief: briefRequest(body.brief) });
    return sendJson(response, 200, projectDto(project));
  }

  for (const [suffix, operation] of [["description-suggestions", "description_suggestion"], ["storyboard-generations", "storyboard_generation"], ["candidate-generations", "candidate_generation"]]) {
    const generationPath = matchPath(url.pathname, `/v1/workspaces/:workspaceId/projects/:projectId/${suffix}`);
    if (!generationPath || method !== "POST") continue;
    const workspaceId = validateId(generationPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const body = await readJson(request, context.bodyLimitBytes);
    const allowed = operation === "candidate_generation" ? ["revision_id", "revision_version", "fencing_token", "provider", "storyboard_task_id", "direction_index", "image_asset_id"] : ["revision_id", "revision_version", "fencing_token", "provider"];
    validateObject(body, allowed, allowed);
    const task = await context.controlPlane.createGenerationTask(actor, { workspaceId, projectId: validateId(generationPath.projectId, "projectId"), operation,
      revisionId: validateId(body.revision_id, "revision_id"), revisionVersion: validateInteger(body.revision_version, "revision_version", { min: 1 }), fencingToken: validateInteger(body.fencing_token, "fencing_token", { min: 1 }),
      provider: providerRequest(body.provider), storyboardTaskId: body.storyboard_task_id === undefined ? null : validateId(body.storyboard_task_id, "storyboard_task_id"), directionIndex: body.direction_index === undefined ? null : validateInteger(body.direction_index, "direction_index", { min: 0, max: 2 }), imageAssetId: body.image_asset_id === undefined ? null : validateId(body.image_asset_id, "image_asset_id"), idempotencyKey: idempotencyHeader(request) });
    return sendJson(response, 202, taskDto(task));
  }

  const capabilities = matchPath(url.pathname, "/v1/workspaces/:workspaceId/generation-capabilities");
  if (capabilities && method === "GET") {
    const workspaceId = validateId(capabilities.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    return sendJson(response, 200, { items: await context.controlPlane.listGenerationCapabilities(actor, workspaceId) });
  }

  const assets = matchPath(url.pathname, "/v1/workspaces/:workspaceId/assets");
  if (assets && method === "GET") {
    const workspaceId = validateId(assets.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    return sendJson(response, 200, listDto((await context.controlPlane.listAssets(actor, workspaceId)).map(assetDto)));
  }
  if (assets && method === "POST") {
    const workspaceId = validateId(assets.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["project_id", "kind", "upload_intent", "metadata"], ["project_id", "kind"]);
    rejectIdentityBody(body);
    const uploadIntent = validateUploadIntent(body.upload_intent);
    if (body.metadata !== undefined) validatePlainObject(body.metadata, "metadata");
    const asset = await context.controlPlane.createAsset(actor, {
      workspaceId,
      projectId: validateId(body.project_id, "project_id"),
      kind: validateEnum(body.kind, "kind", ["image", "video", "audio", "document"]),
      uploadIntent,
      metadata: body.metadata ?? {},
      idempotencyKey
    });
    return sendJson(response, 201, assetDto(asset));
  }

  const assetPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/assets/:assetId");
  if (assetPath && method === "GET") {
    const workspaceId = validateId(assetPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const asset = await context.controlPlane.getAsset(actor, validateId(assetPath.assetId, "assetId"), workspaceId);
    if (!asset) throw new ResourceNotFoundError();
    return sendJson(response, 200, assetDto(asset));
  }

  const uploadComplete = matchPath(url.pathname, "/v1/workspaces/:workspaceId/assets/:assetId/upload/complete");
  if (uploadComplete && method === "POST") {
    const workspaceId = validateId(uploadComplete.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    const body = await readOptionalJson(request, context.bodyLimitBytes);
    validateObject(body, ["etag", "content_type", "byte_size"], []);
    rejectIdentityBody(body);
    const asset = await context.controlPlane.completeAssetUpload(actor, workspaceId, validateId(uploadComplete.assetId, "assetId"), {
      etag: validateOptionalString(body.etag, "etag", { max: 512 }) ?? null,
      contentType: validateOptionalString(body.content_type, "content_type", { max: 255 }) ?? null,
      byteSize: body.byte_size === undefined ? null : validateInteger(body.byte_size, "byte_size", { min: 0 }),
      idempotencyKey
    });
    return sendJson(response, 200, assetDto(asset));
  }

  const uploadAbort = matchPath(url.pathname, "/v1/workspaces/:workspaceId/assets/:assetId/upload/abort");
  if (uploadAbort && method === "POST") {
    const workspaceId = validateId(uploadAbort.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    await ensureEmptyBody(request);
    const asset = await context.controlPlane.abortAssetUpload(actor, workspaceId, validateId(uploadAbort.assetId, "assetId"), { idempotencyKey });
    return sendJson(response, 200, assetDto(asset));
  }

  const tasks = matchPath(url.pathname, "/v1/workspaces/:workspaceId/tasks");
  if (tasks) {
    const workspaceId = validateId(tasks.workspaceId, "workspaceId");
    if (method === "GET") {
      await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
      return sendJson(response, 200, listDto((await context.controlPlane.listTasks(actor, workspaceId)).map(taskDto)));
    }
    if (method === "POST") {
      await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
      const idempotencyKey = idempotencyHeader(request);
      const body = await readJson(request, context.bodyLimitBytes);
      validateObject(body, ["type", "project_id", "revision_id", "input"], ["type", "revision_id"]);
      rejectIdentityBody(body);
      if (body.input !== undefined) validatePlainObject(body.input, "input");
      const task = await context.controlPlane.createTask(actor, {
        workspaceId,
        projectId: body.project_id === undefined ? null : validateId(body.project_id, "project_id"),
        revisionId: validateId(body.revision_id, "revision_id"),
        type: validateEnum(body.type, "type", ["generation", "render", "export"]),
        input: body.input ?? {},
        idempotencyKey
      });
      return sendJson(response, 202, taskDto(task));
    }
  }

  const cancellation = matchPath(url.pathname, "/v1/workspaces/:workspaceId/tasks/:taskId/cancel");
  if (cancellation && method === "POST") {
    const workspaceId = validateId(cancellation.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, ELEVATED_ROLES, context.controlPlane);
    await ensureEmptyBody(request);
    const task = await context.controlPlane.cancelTask(actor, workspaceId, validateId(cancellation.taskId, "taskId"));
    return sendJson(response, 202, taskDto(task));
  }

  const taskPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/tasks/:taskId");
  if (taskPath && method === "GET") {
    const workspaceId = validateId(taskPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const task = await context.controlPlane.getTaskInWorkspace(actor, workspaceId, validateId(taskPath.taskId, "taskId"));
    if (!task) throw new ResourceNotFoundError();
    return sendJson(response, 200, taskDto(task));
  }

  const taskRetry = matchPath(url.pathname, "/v1/workspaces/:workspaceId/tasks/:taskId/retry");
  if (taskRetry && method === "POST") {
    const workspaceId = validateId(taskRetry.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    await ensureEmptyBody(request);
    const task = await context.controlPlane.retryTask(actor, workspaceId, validateId(taskRetry.taskId, "taskId"), { idempotencyKey });
    return sendJson(response, 202, taskDto(task));
  }

  const approvals = matchPath(url.pathname, "/v1/workspaces/:workspaceId/approvals");
  if (approvals && method === "GET") {
    const workspaceId = validateId(approvals.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    return sendJson(response, 200, listDto((await context.controlPlane.listApprovals(actor, workspaceId)).map(approvalDto)));
  }
  if (approvals && method === "POST") {
    const workspaceId = validateId(approvals.workspaceId, "workspaceId");
    requireSubjectType(principal, "user");
    await authorizeWorkspace(principal, workspaceId, ELEVATED_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["revision_id", "render_task_id", "decision"], ["revision_id", "render_task_id"]);
    rejectIdentityBody(body);
    const approval = await context.controlPlane.recordApproval(actor, {
      workspaceId,
      revisionId: validateId(body.revision_id, "revision_id"),
      renderTaskId: validateId(body.render_task_id, "render_task_id"),
      decision: body.decision === undefined ? "approved" : validateEnum(body.decision, "decision", ["approved", "rejected"]),
      idempotencyKey
    });
    return sendJson(response, 201, approvalDto(approval));
  }

  const approvalPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/approvals/:approvalId");
  if (approvalPath && method === "GET") {
    const workspaceId = validateId(approvalPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const approval = await context.controlPlane.getApproval(actor, workspaceId, validateId(approvalPath.approvalId, "approvalId"));
    return sendJson(response, 200, approvalDto(approval));
  }

  const exportsPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/exports");
  if (exportsPath && method === "GET") {
    const workspaceId = validateId(exportsPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    return sendJson(response, 200, listDto((await context.controlPlane.listExports(actor, workspaceId)).map(exportDto)));
  }
  if (exportsPath && method === "POST") {
    const workspaceId = validateId(exportsPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, WRITE_ROLES, context.controlPlane);
    const idempotencyKey = idempotencyHeader(request);
    const body = await readJson(request, context.bodyLimitBytes);
    validateObject(body, ["revision_id", "render_task_id", "approval_id", "profile"], ["revision_id", "render_task_id", "approval_id"]);
    rejectIdentityBody(body);
    const exportRecord = await context.controlPlane.createExport(actor, {
      workspaceId,
      revisionId: validateId(body.revision_id, "revision_id"),
      renderTaskId: validateId(body.render_task_id, "render_task_id"),
      approvalId: validateId(body.approval_id, "approval_id"),
      profile: validateOptionalString(body.profile, "profile", { max: 200 }) ?? "default",
      idempotencyKey
    });
    return sendJson(response, 202, exportDto(exportRecord));
  }

  const exportPath = matchPath(url.pathname, "/v1/workspaces/:workspaceId/exports/:exportId");
  if (exportPath && method === "GET") {
    const workspaceId = validateId(exportPath.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const record = await context.controlPlane.getExport(actor, workspaceId, validateId(exportPath.exportId, "exportId"));
    return sendJson(response, 200, exportDto(record));
  }

  const exportStatus = matchPath(url.pathname, "/v1/workspaces/:workspaceId/exports/:exportId/status");
  if (exportStatus && method === "GET") {
    const workspaceId = validateId(exportStatus.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const record = await context.controlPlane.getExportStatus(actor, workspaceId, validateId(exportStatus.exportId, "exportId"));
    return sendJson(response, 200, exportDto(record));
  }

  const download = matchPath(url.pathname, "/v1/workspaces/:workspaceId/exports/:exportId/download");
  if (download && method === "GET") {
    const workspaceId = validateId(download.workspaceId, "workspaceId");
    await authorizeWorkspace(principal, workspaceId, READ_ROLES, context.controlPlane);
    const exportRecord = await context.controlPlane.getExportDownload(actor, workspaceId, validateId(download.exportId, "exportId"));
    return sendJson(response, 200, exportDto(exportRecord));
  }

  throw new ApiError(404, "RESOURCE_NOT_FOUND", "Resource not found");
}

async function authenticate(request, verifyBearer) {
  const distinct = request.headersDistinct?.authorization;
  if (!Array.isArray(distinct) || distinct.length !== 1) throw authenticationRequired();
  const authorization = distinct[0];
  if (typeof authorization !== "string" || authorization.length > 4096) throw authenticationRequired();
  const match = /^Bearer ([^\s,]+)$/.exec(authorization);
  if (!match) throw authenticationRequired();
  let candidate;
  try {
    candidate = await verifyBearer(match[1]);
  } catch {
    throw authenticationRequired();
  }
  if (!candidate) throw authenticationRequired();
  try {
    return normalizePrincipal(candidate);
  } catch {
    throw authenticationRequired();
  }
}

function normalizePrincipal(candidate) {
  validateObject(candidate, ["subject_id", "subject_type", "memberships"], ["subject_id", "subject_type", "memberships"]);
  const subjectId = validateId(candidate.subject_id, "subject_id");
  if (!SUBJECT_TYPES.has(candidate.subject_type)) throw invalid("subject_type is invalid");
  if (!Array.isArray(candidate.memberships) || candidate.memberships.length > 256) throw invalid("memberships must be an array with at most 256 entries");
  const seenWorkspaces = new Set();
  const memberships = candidate.memberships.map((membership) => {
    validateObject(membership, ["workspace_id", "role", "scopes"], ["workspace_id", "role"]);
    if (!ROLES.has(membership.role)) throw invalid("membership role is invalid");
    if (membership.scopes !== undefined && (!Array.isArray(membership.scopes) || membership.scopes.length > 64 ||
        membership.scopes.some((scope) => typeof scope !== "string" || scope.length > 256))) {
      throw invalid("membership scopes are invalid");
    }
    const workspaceId = validateId(membership.workspace_id, "workspace_id");
    if (seenWorkspaces.has(workspaceId)) throw invalid("memberships contain a duplicate workspace");
    seenWorkspaces.add(workspaceId);
    const normalized = {
      workspace_id: workspaceId,
      role: membership.role
    };
    if (membership.scopes !== undefined) normalized.scopes = Object.freeze([...membership.scopes]);
    return Object.freeze(normalized);
  });
  return Object.freeze({ subject_id: subjectId, subject_type: candidate.subject_type, memberships: Object.freeze(memberships) });
}

async function authorizeWorkspace(principal, workspaceId, allowedRoles, controlPlane) {
  const role = await controlPlane.getWorkspaceRole(principal.subject_id, workspaceId);
  if (role === null) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Resource not found");
  if (role === "worker" || !allowedRoles.has(role)) {
    throw new ApiError(403, "PERMISSION_DENIED", "Permission denied");
  }
}

async function authorizeWorkerService(principal, workspaceId, controlPlane) {
  requireSubjectType(principal, "service");
  const role = await controlPlane.getWorkspaceRole(principal.subject_id, workspaceId);
  if (role === null) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Resource not found");
  if (role !== "worker") throw new ApiError(403, "PERMISSION_DENIED", "Permission denied");
}

function capabilityAllowed(principal, capability) {
  if (!["generation", "render", "export"].includes(capability)) return false;
  const scopes = principal.memberships.flatMap((membership) => membership.scopes ?? []);
  if (scopes.length > 0) return scopes.includes(`task:${capability}`) || scopes.includes(capability);
  if (capability === "render") return principal.subject_id === "renderer-local";
  if (capability === "export") return principal.subject_id === "export-worker-local";
  return principal.subject_id !== "renderer-local" && principal.subject_id !== "export-worker-local";
}

function requireSubjectType(principal, expected) {
  if (principal.subject_type !== expected) throw new ApiError(403, "PERMISSION_DENIED", "Permission denied");
}

async function readJson(request, limit) {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw invalid("Content-Type must be application/json");
  }
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > limit) throw invalid("Request body is too large");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw invalid("Request body is too large");
    chunks.push(chunk);
  }
  if (size === 0) throw invalid("Request body is required");
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw invalid("Request body must be valid JSON");
  }
  validatePlainObject(body, "request body");
  validateJsonStructure(body);
  return body;
}

async function readOptionalJson(request, limit) {
  const length = request.headers["content-length"];
  if (length === "0") {
    await ensureEmptyBody(request);
    return {};
  }
  if (length === undefined && request.headers["content-type"] === undefined) {
    await ensureEmptyBody(request);
    return {};
  }
  return readJson(request, limit);
}

async function ensureEmptyBody(request) {
  const length = request.headers["content-length"];
  if (length !== undefined && length !== "0") throw invalid("Request body is not supported");
  for await (const chunk of request) {
    if (chunk.length > 0) throw invalid("Request body is not supported");
  }
}

function idempotencyHeader(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || value.length < 8 || value.length > 256 || value.trim() !== value) {
    throw invalid("Idempotency-Key must contain 8 to 256 characters");
  }
  return value;
}

function ifMatchHeader(request) {
  const value = request.headers["if-match"];
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^"[0-9]+"$/.test(value)) throw invalid("If-Match must be a quoted resource version");
  return Number(value.slice(1, -1));
}

function rejectIdentityHeaders(headers) {
  for (const name of FORBIDDEN_IDENTITY_HEADERS) {
    if (headers[name] !== undefined) throw invalid("Identity headers are not accepted");
  }
}

function rejectIdentityBody(value) {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(normalizeKey(key))) throw invalid("Identity fields are not accepted in the request body");
  }
}

function rejectRequestIdentityInputs(request, url) {
  rejectIdentityHeaders(request.headers);
  if (url.searchParams.size > 0) throw invalid("Query parameters are not supported");
}

function validateJsonStructure(value) {
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > JSON_LIMITS.maxNodes) throw invalid("Request JSON contains too many values");
    if (current.depth > JSON_LIMITS.maxDepth) throw invalid("Request JSON is too deeply nested");
    if (typeof current.value === "string" && current.value.length > JSON_LIMITS.maxStringLength) {
      throw invalid("Request JSON contains an oversized string");
    }
    if (Array.isArray(current.value)) {
      if (current.value.length > JSON_LIMITS.maxArrayItems) throw invalid("Request JSON contains an oversized array");
      for (const nested of current.value) stack.push({ value: nested, depth: current.depth + 1 });
    } else if (isPlainObject(current.value)) {
      const values = Object.values(current.value);
      if (values.length > JSON_LIMITS.maxObjectKeys) throw invalid("Request JSON contains an oversized object");
      for (const nested of values) stack.push({ value: nested, depth: current.depth + 1 });
    }
  }
}

function validateUploadIntent(value) {
  if (value === undefined) return null;
  validateObject(value, ["content_type", "byte_size"], ["content_type", "byte_size"]);
  return {
    contentType: validateString(value.content_type, "upload_intent.content_type", { max: 255 }),
    byteSize: validateInteger(value.byte_size, "upload_intent.byte_size", { min: 1 })
  };
}

function validateObject(value, allowed, requiredFields) {
  validatePlainObject(value, "object");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`Unexpected field: ${key}`);
  }
  for (const key of requiredFields) {
    if (!Object.hasOwn(value, key)) throw invalid(`${key} is required`);
  }
}

function validatePlainObject(value, field) {
  if (!isPlainObject(value)) throw invalid(`${field} must be an object`);
  return value;
}

function validateId(value, field) {
  const result = validateString(value, field, { max: 128 });
  if (!ID_PATTERN.test(result)) throw invalid(`${field} contains invalid characters`);
  return result;
}

function validateOptionalString(value, field, options) {
  return value === undefined ? undefined : validateString(value, field, options);
}

function validateString(value, field, { min = 1, max = Infinity } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > max || (min > 0 && value.trim() === "")) {
    throw invalid(`${field} is invalid`);
  }
  return value;
}

function validateInteger(value, field, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${field} is invalid`);
  return value;
}

function validateEnum(value, field, allowed) {
  if (!allowed.includes(value)) throw invalid(`${field} is invalid`);
  return value;
}

function matchPath(pathname, template) {
  const names = [];
  const pattern = template.split("/").map((part) => {
    if (!part.startsWith(":")) return escapeRegex(part);
    names.push(part.slice(1));
    return "([^/]+)";
  }).join("/");
  const match = new RegExp(`^${pattern}$`).exec(pathname);
  if (!match) return null;
  const result = {};
  for (let index = 0; index < names.length; index += 1) {
    try {
      result[names[index]] = decodeURIComponent(match[index + 1]);
    } catch {
      throw invalid("Path contains invalid encoding");
    }
  }
  return result;
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  response.end(payload);
}

function sendError(response, error) {
  const mapped = mapError(error);
  const contract = sanitizeErrorContract({ code: mapped.code, message: mapped.message, retryable: mapped.retryable });
  if (mapped.status === 401) response.setHeader("WWW-Authenticate", "Bearer");
  sendJson(response, mapped.status, { error: contract });
}

function mapError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof ResourceNotFoundError || error instanceof UnauthorizedError) {
    return new ApiError(404, "RESOURCE_NOT_FOUND", "Resource not found");
  }
  if (error instanceof ValidationError) return new ApiError(400, "INVALID_REQUEST", error.message);
  if (error instanceof IdempotencyConflictError) return new ApiError(409, "IDEMPOTENCY_CONFLICT", error.message);
  if (error instanceof StaleRevisionError) return new ApiError(409, "STALE_REVISION", error.message);
  if (error instanceof ApprovalRequiredError) return new ApiError(409, "APPROVAL_REQUIRED", error.message);
  if (error instanceof TaskNotCancellableError) return new ApiError(409, "TASK_NOT_CANCELLABLE", error.message);
  if (error instanceof DependencyUnavailableError) return new ApiError(503, "DEPENDENCY_UNAVAILABLE", error.message, true);
  if (error instanceof ConflictError) {
    const status = error.publicCode === "INVALID_STATE_TRANSITION" ? 409 : 400;
    return new ApiError(status, error.publicCode, error.message);
  }
  return new ApiError(500, "INTERNAL_ERROR", "Unexpected component failure");
}

function authenticationRequired() {
  return new ApiError(401, "AUTHENTICATION_REQUIRED", "Authentication required");
}

function invalid(message) {
  return new ApiError(400, "INVALID_REQUEST", message);
}

function listDto(items) {
  return { items, next_cursor: null };
}

async function principalDto(principal, controlPlane) {
  const claims = new Map(principal.memberships.map((membership) => [membership.workspace_id, membership]));
  return {
    subject_id: principal.subject_id,
    subject_type: principal.subject_type,
    memberships: (await controlPlane.listPrincipalMemberships(principal.subject_id)).map(({ workspaceId, role }) => {
      const membership = { workspace_id: workspaceId, role };
      const scopes = claims.get(workspaceId)?.scopes;
      if (scopes) membership.scopes = [...scopes];
      return membership;
    })
  };
}

function workspaceDto(value) {
  return { id: value.id, name: value.name, created_at: value.createdAt };
}

function projectDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    name: value.name,
    description: value.description,
    brief: value.brief ? briefDto(value.brief) : undefined,
    current_revision: value.currentRevision ? { revision_id: value.currentRevision.revisionId, revision_version: value.currentRevision.revisionVersion, fencing_token: value.currentRevision.fencingToken } : undefined,
    version: value.version,
    created_at: value.createdAt
  });
}

function revisionDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    project_id: value.projectId,
    version: value.version,
    manifest: projectPublicData(value.manifest),
    projection: value.projection ? workflowProjectionDto(value.projection) : undefined,
    created_at: value.createdAt
  });
}

function assetDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    project_id: value.projectId,
    kind: value.kind,
    metadata: projectPublicData(value.metadata),
    status: value.status,
    content_type: value.contentType,
    byte_size: value.byteSize,
    upload: value.upload ? {
      upload_id: value.upload.uploadId,
      upload_url: value.upload.uploadUrl,
      method: value.upload.method,
      headers: projectPublicHeaders(value.upload.headers),
      expires_at: value.upload.expiresAt
    } : undefined,
    media: value.media ? {
      preview_url: value.media.previewUrl,
      expires_at: value.media.expiresAt,
      content_type: value.media.contentType,
      dimensions: value.media.dimensions,
      duration_ms: value.media.durationMs,
      captions: value.media.captions.map((caption) => ({
        url: caption.url,
        expires_at: caption.expiresAt,
        language: caption.language,
        kind: caption.kind,
        label: caption.label
      }))
    } : undefined,
    created_at: value.createdAt
  });
}

function taskDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    project_id: value.projectId,
    revision_id: value.revisionId,
    revision_version: value.revisionVersion,
    fencing_token: value.fencingToken,
    operation: value.operation,
    parent_task_id: value.parentTaskId,
    type: value.type,
    state: value.status,
    attempt: value.attempt,
    progress: value.progress ? compact({
      stage_id: value.progress.stageId,
      percent: value.progress.percent,
      message: value.progress.message
    }) : undefined,
    stages: value.stages?.map((stage) => compact({ id: stage.id, label: stage.label, state: stage.state, percent: stage.percent })),
    media_asset_id: value.mediaAssetId,
    preview_asset_id: value.previewAssetId,
    created_at: value.createdAt,
    updated_at: value.updatedAt,
    effect: value.effect === undefined || value.effect === null ? undefined : projectPublicData(value.effect),
    result: value.result === undefined ? undefined : projectPublicData(value.result),
    error: value.error === undefined ? undefined : sanitizeErrorContract(value.error)
  });
}

function providerRequest(value) {
  validateObject(value, ["provider", "model"], ["provider", "model"]);
  return { provider: validateString(value.provider, "provider.provider", { max: 64 }), model: validateString(value.model, "provider.model", { max: 128 }) };
}

function briefRequest(value) {
  validateObject(value, ["industry", "creative_purpose", "target_audience", "primary_message"], ["industry", "creative_purpose", "target_audience", "primary_message"]);
  const category = (source, field) => {
    validateObject(source, ["value", "custom_label"], ["value"]);
    const value = validateString(source.value, `${field}.value`, { max: 100 });
    const customLabel = validateOptionalString(source.custom_label, `${field}.custom_label`, { max: 100 });
    if ((value === "custom") !== (customLabel !== undefined)) throw invalid(`${field}.custom_label is invalid`);
    return customLabel === undefined ? { value } : { value, customLabel };
  };
  return { industry: category(value.industry, "brief.industry"), creativePurpose: category(value.creative_purpose, "brief.creative_purpose"),
    targetAudience: validateString(value.target_audience, "brief.target_audience", { max: 1000 }), primaryMessage: validateString(value.primary_message, "brief.primary_message", { max: 1000 }) };
}

function briefDto(value) {
  const category = (source) => compact({ value: source.value, custom_label: source.customLabel });
  return { industry: category(value.industry), creative_purpose: category(value.creativePurpose), target_audience: value.targetAudience, primary_message: value.primaryMessage };
}

function internalTaskLeaseDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    project_id: value.projectId,
    revision_id: value.revisionId,
    type: value.type,
    input: value.input,
    render_descriptor: value.renderDescriptor ? {
      revision_id: value.renderDescriptor.revisionId,
      manifest: projectPublicData(value.renderDescriptor.manifest),
      source_asset_id: value.renderDescriptor.sourceAssetId,
      source_object_key: value.renderDescriptor.sourceObjectKey,
      source_url: value.renderDescriptor.sourceUrl,
      source_content_type: value.renderDescriptor.sourceContentType,
      source_byte_size: value.renderDescriptor.sourceByteSize,
      output_object_key: value.renderDescriptor.outputObjectKey,
      output_upload_url: value.renderDescriptor.outputUploadUrl
    } : undefined,
    timeout_seconds: value.timeoutSeconds,
    created_at: value.createdAt,
    lease_owner: value.leaseOwner,
    lease_token: String(value.leaseToken),
    lease_expires_at: value.leaseExpiresAt,
    state: value.status
  });
}

function approvalDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    revision_id: value.revisionId,
    render_task_id: value.renderTaskId,
    state: value.state,
    decided_by_subject_id: value.decidedBySubjectId,
    created_at: value.createdAt
  });
}

function exportDto(value) {
  return compact({
    id: value.id,
    workspace_id: value.workspaceId,
    revision_id: value.revisionId,
    render_task_id: value.renderTaskId,
    approval_id: value.approvalId,
    state: value.state,
    profile: value.profile,
    name: value.name,
    download_url: value.downloadUrl,
    download_url_expires_at: value.downloadUrlExpiresAt,
    created_at: value.createdAt
  });
}

function workflowProjectionDto(value) {
  return {
    scenes: value.scenes.map((scene) => ({ ...scene })),
    candidates: value.candidates.map((candidate) => ({ ...candidate })),
    selected_candidate_id: value.selectedCandidateId ?? null,
    render_task_id: value.renderTaskId ?? null
  };
}

function projectPublicHeaders(headers) {
  if (!isPlainObject(headers)) return {};
  const result = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!isForbiddenPublicDataKey(normalizeKey(key)) && typeof value === "string") result[key] = redactString(value, 4096);
  }
  return result;
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, nested]) => nested !== undefined && nested !== null));
}

function projectPublicData(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const projected = value.map((nested) => projectPublicData(nested, seen));
    seen.delete(value);
    return projected;
  }
  if (!isPlainObject(value)) return null;
  if (seen.has(value)) return null;
  seen.add(value);
  const projected = {};
  for (const [key, nested] of Object.entries(value)) {
    if (!isForbiddenPublicDataKey(normalizeKey(key))) projected[key] = projectPublicData(nested, seen);
  }
  seen.delete(value);
  return projected;
}

function isForbiddenPublicDataKey(normalizedKey) {
  return FORBIDDEN_PUBLIC_DATA_KEYS.has(normalizedKey) ||
    normalizedKey.startsWith("provider") ||
    ["objectkey", "resulturl", "signedurl", "externaljobid"].some((suffix) => normalizedKey.endsWith(suffix)) ||
    SENSITIVE_PUBLIC_DATA_KEYS.has(normalizedKey) ||
    SENSITIVE_PUBLIC_DATA_SUFFIXES.some((candidate) => normalizedKey.endsWith(candidate)) ||
    PUBLIC_HEADER_CONTAINERS.has(normalizedKey) ||
    normalizedKey.endsWith("headers");
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}
