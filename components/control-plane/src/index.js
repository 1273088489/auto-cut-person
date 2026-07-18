import { randomUUID } from "node:crypto";
import {
  TASK_STATES,
  TASK_STATE_TRANSITIONS,
  TERMINAL_TASK_STATES,
  createTaskReference
} from "./contracts.js";
import {
  SANITIZER_POLICY,
  redactString,
  sanitize,
  sanitizeErrorContract
} from "../../contracts/security/v1/sanitizer.mjs";

const PUBLIC_ERROR_CODES = new Set(SANITIZER_POLICY.public_error_codes);
const TASK_DETAIL_FIELDS = new Set(["code", "message", "retryable", "stage", "operation", "attempt", "provider_status", "request_id"]);

export class ControlPlaneError extends Error {
  constructor(message, code, publicCode = "INTERNAL_ERROR") {
    super(message);
    this.name = "ControlPlaneError";
    this.code = code;
    this.publicCode = publicCode;
  }

  toContract() {
    return sanitizeErrorContract({ code: this.publicCode, message: this.message, retryable: false });
  }
}

export class UnauthorizedError extends ControlPlaneError {
  constructor() {
    super("workspace access is not authorized", "WORKSPACE_ACCESS_DENIED", "PERMISSION_DENIED");
    this.name = "UnauthorizedError";
  }
}

export class ValidationError extends ControlPlaneError {
  constructor(message) {
    super(message, "VALIDATION_ERROR", "INVALID_REQUEST");
    this.name = "ValidationError";
  }
}

export class ConflictError extends ControlPlaneError {
  constructor(message, publicCode = "INVALID_REQUEST") {
    super(message, "CONFLICT", publicCode);
    this.name = "ConflictError";
  }
}

export class IdempotencyConflictError extends ConflictError {
  constructor() {
    super("Idempotency key is already used with different input", "IDEMPOTENCY_CONFLICT");
    this.name = "IdempotencyConflictError";
  }
}

export class ResourceNotFoundError extends ControlPlaneError {
  constructor() {
    super("Resource not found", "RESOURCE_NOT_FOUND", "RESOURCE_NOT_FOUND");
    this.name = "ResourceNotFoundError";
  }
}

export class StaleRevisionError extends ConflictError {
  constructor() {
    super("Revision or resource version is stale", "STALE_REVISION");
    this.name = "StaleRevisionError";
  }
}

export class ApprovalRequiredError extends ConflictError {
  constructor() {
    super("An approval for the exact revision and render is required", "APPROVAL_REQUIRED");
    this.name = "ApprovalRequiredError";
  }
}

export class TaskNotCancellableError extends ConflictError {
  constructor() {
    super("Task is not cancellable", "TASK_NOT_CANCELLABLE");
    this.name = "TaskNotCancellableError";
  }
}

export class DependencyUnavailableError extends ControlPlaneError {
  constructor() {
    super("Required dependency is unavailable", "DEPENDENCY_UNAVAILABLE", "DEPENDENCY_UNAVAILABLE");
    this.name = "DependencyUnavailableError";
  }
}

const nowIso = () => new Date().toISOString();
const clone = (value) => structuredClone(value);
const required = (value, field) => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(`${field} is required`);
  }
  return value.trim();
};

/**
 * In-memory repository and use-case boundary used to prove the HTTP contract.
 * NXT-004 can replace storage while preserving these operations.
 */
export class ControlPlane {
  constructor({ clock = nowIso, idFactory = () => randomUUID() } = {}) {
    this.clock = clock;
    this.idFactory = idFactory;
    this.workspaces = new Map();
    this.memberships = new Map();
    this.projects = new Map();
    this.revisions = new Map();
    this.assets = new Map();
    this.templates = new Map();
    this.tasks = new Map();
    this.approvals = new Map();
    this.exports = new Map();
    this.idempotencyRecords = new Map();
    this.auditRecords = [];
    this.usageReferences = [];
  }

  _actor(actor) {
    return { userId: required(actor?.userId, "actor.userId") };
  }

  _workspace(actor, workspaceId, elevated = false) {
    const principal = this._actor(actor);
    const workspace = this.workspaces.get(workspaceId);
    const membership = this.memberships.get(`${workspaceId}:${principal.userId}`);
    if (!workspace || !membership || (elevated && !["owner", "admin"].includes(membership.role))) {
      throw new UnauthorizedError();
    }
    return { principal, workspace, membership };
  }

  _record(actor, workspaceId, action, entityType, entityId, metadata = {}) {
    const principal = this._actor(actor);
    this.auditRecords.push({
      id: this.idFactory(),
      workspaceId,
      actorUserId: principal.userId,
      action,
      entityType,
      entityId,
      metadata: sanitize(metadata),
      createdAt: this.clock()
    });
  }

  _idempotent(scope, key, input, create) {
    if (key === undefined || key === null) return create();
    const normalizedKey = required(key, "idempotencyKey");
    const indexKey = `${scope}:${normalizedKey}`;
    const fingerprint = stableStringify(input);
    const existing = this.idempotencyRecords.get(indexKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new IdempotencyConflictError();
      return clone(existing.value);
    }
    const value = create();
    this.idempotencyRecords.set(indexKey, { fingerprint, value: clone(value) });
    return clone(value);
  }

  createWorkspace(actor, { name, id, idempotencyKey } = {}) {
    const principal = this._actor(actor);
    return this._idempotent(`workspace:create:${principal.userId}`, idempotencyKey, { name, id }, () => {
      const workspaceId = id ?? `ws_${this.idFactory()}`;
      if (this.workspaces.has(workspaceId)) throw new ConflictError("workspace already exists");
      const workspace = { id: workspaceId, name: required(name, "name"), createdAt: this.clock() };
      this.workspaces.set(workspaceId, workspace);
      this.memberships.set(`${workspaceId}:${principal.userId}`, {
        workspaceId,
        userId: principal.userId,
        role: "owner",
        createdAt: this.clock()
      });
      this._record(principal, workspaceId, "workspace.created", "workspace", workspaceId);
      return workspace;
    });
  }

  getWorkspace(actor, workspaceId) {
    const id = required(workspaceId, "workspaceId");
    this._workspace(actor, id);
    return clone(this.workspaces.get(id));
  }

  addWorkspaceMember(actor, { workspaceId, userId, role = "member" } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"), true);
    const memberId = required(userId, "userId");
    if (!["admin", "member", "viewer", "worker"].includes(role)) throw new ValidationError("invalid role");
    const membership = { workspaceId, userId: memberId, role, createdAt: this.clock() };
    this.memberships.set(`${workspaceId}:${memberId}`, membership);
    this._record(actor, workspaceId, "workspace.member_added", "membership", `${workspaceId}:${memberId}`);
    return clone(membership);
  }

  createProject(actor, { workspaceId, name, description = "", idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return this._idempotent(`project:create:${workspaceId}`, idempotencyKey, { name, description }, () => {
      const project = {
        id: `project_${this.idFactory()}`,
        workspaceId,
        name: required(name, "name"),
        description,
        version: 1,
        createdAt: this.clock()
      };
      this.projects.set(project.id, project);
      this._record(actor, workspaceId, "project.created", "project", project.id);
      return project;
    });
  }

  getProject(actor, projectId) {
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project) return null;
    this._workspace(actor, project.workspaceId);
    return clone(project);
  }

  listProjects(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return clone([...this.projects.values()].filter((project) => project.workspaceId === workspaceId));
  }

  getWorkspaceRole(subjectId, workspaceId) {
    const userId = required(subjectId, "subjectId");
    const id = required(workspaceId, "workspaceId");
    return this.memberships.get(`${id}:${userId}`)?.role ?? null;
  }

  listPrincipalMemberships(subjectId) {
    const userId = required(subjectId, "subjectId");
    return clone([...this.memberships.values()]
      .filter((membership) => membership.userId === userId)
      .map(({ workspaceId, role }) => ({ workspaceId, role })));
  }

  createRevision(actor, { workspaceId, projectId, manifest, expectedVersion = null, idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project || project.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    return this._idempotent(`revision:create:${workspaceId}:${projectId}`, idempotencyKey, { manifest, expectedVersion }, () => {
      if (expectedVersion !== null && expectedVersion !== project.version) throw new StaleRevisionError();
      const existingCount = [...this.revisions.values()].filter((revision) => revision.projectId === projectId).length;
      const revision = {
        id: `revision_${this.idFactory()}`,
        workspaceId,
        projectId,
        version: existingCount + 1,
        manifest: clone(manifest),
        createdAt: this.clock()
      };
      project.version += 1;
      this.revisions.set(revision.id, revision);
      this._record(actor, workspaceId, "revision.created", "revision", revision.id, { projectId, version: revision.version });
      return revision;
    });
  }

  listRevisions(actor, workspaceId, projectId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project || project.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    return clone([...this.revisions.values()].filter((revision) => revision.projectId === projectId));
  }

  createAsset(actor, { workspaceId, projectId, kind, objectKey = null, uploadIntent = null, metadata = {}, idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project || project.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    return this._idempotent(`asset:create:${workspaceId}`, idempotencyKey, { projectId, kind, objectKey, uploadIntent, metadata }, () => {
      const asset = {
        id: `asset_${this.idFactory()}`,
        workspaceId,
        projectId,
        kind: required(kind, "kind"),
        objectKey: objectKey === null ? null : required(objectKey, "objectKey"),
        uploadIntent: clone(uploadIntent),
        metadata: clone(metadata),
        createdAt: this.clock()
      };
      this.assets.set(asset.id, asset);
      this._record(actor, workspaceId, "asset.created", "asset", asset.id);
      return asset;
    });
  }

  getAsset(actor, assetId) {
    const asset = this.assets.get(required(assetId, "assetId"));
    if (!asset) return null;
    this._workspace(actor, asset.workspaceId);
    return clone(asset);
  }

  createTemplate(actor, { workspaceId, name, manifest = {} } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const template = {
      id: `template_${this.idFactory()}`,
      workspaceId,
      name: required(name, "name"),
      manifest: clone(manifest),
      createdAt: this.clock()
    };
    this.templates.set(template.id, template);
    this._record(actor, workspaceId, "template.created", "template", template.id);
    return clone(template);
  }

  getTemplate(actor, templateId) {
    const template = this.templates.get(required(templateId, "templateId"));
    if (!template) return null;
    this._workspace(actor, template.workspaceId);
    return clone(template);
  }

  createTask(actor, {
    workspaceId,
    projectId = null,
    revisionId = null,
    templateId = null,
    type,
    idempotencyKey,
    timeoutSeconds = 900,
    maxRetries = 3,
    input = {}
  } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new ValidationError("timeoutSeconds must be a positive integer");
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new ValidationError("maxRetries must be a non-negative integer");
    if (projectId !== null) {
      projectId = required(projectId, "projectId");
      if (this.projects.get(projectId)?.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    }
    if (revisionId !== null) {
      revisionId = required(revisionId, "revisionId");
      const revision = this.revisions.get(revisionId);
      if (!revision || revision.workspaceId !== workspaceId || (projectId && revision.projectId !== projectId)) throw new ResourceNotFoundError();
      projectId ??= revision.projectId;
    }
    if (templateId !== null) {
      templateId = required(templateId, "templateId");
      if (this.templates.get(templateId)?.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    }
    return this._idempotent(`task:create:${workspaceId}`, required(idempotencyKey, "idempotencyKey"), {
      projectId, revisionId, templateId, type, timeoutSeconds, maxRetries, input
    }, () => {
      const task = {
        id: `task_${this.idFactory()}`,
        workspaceId,
        projectId,
        revisionId,
        templateId,
        type: required(type, "type"),
        timeoutSeconds,
        maxRetries,
        retryCount: 0,
        attempt: 1,
        status: "queued",
        statusReference: { state: "queued", source: "control-plane", updatedAt: this.clock() },
        input: clone(input),
        createdAt: this.clock(),
        updatedAt: this.clock()
      };
      this.tasks.set(task.id, task);
      this._record(actor, workspaceId, "task.created", "task", task.id);
      return taskForApi(task);
    });
  }

  getTask(actor, taskId) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task) return null;
    this._workspace(actor, task.workspaceId);
    return taskForApi(task);
  }

  listTasks(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return [...this.tasks.values()].filter((task) => task.workspaceId === workspaceId).map(taskForApi);
  }

  updateTaskStatus(actor, taskId, nextState, { source = "control-plane", detail = null } = {}) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task) return null;
    this._workspace(actor, task.workspaceId, true);
    if (!TASK_STATES.includes(nextState)) throw new ValidationError("invalid task state");
    if (task.status !== nextState && !TASK_STATE_TRANSITIONS[task.status].has(nextState)) {
      throw new ConflictError(`invalid task transition: ${task.status} -> ${nextState}`, "INVALID_STATE_TRANSITION");
    }
    const safeSource = redactString(required(source, "source"), 128);
    const safeDetail = projectTaskDetail(detail);
    task.status = nextState;
    task.statusReference = { state: nextState, source: safeSource, detail: safeDetail, updatedAt: this.clock() };
    task.updatedAt = this.clock();
    this._record(actor, task.workspaceId, `task.${nextState}`, "task", task.id, { source: safeSource, detail: safeDetail });
    return taskForApi(task);
  }

  cancelTask(actor, workspaceId, taskId) {
    this._workspace(actor, required(workspaceId, "workspaceId"), true);
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task || task.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    if (TERMINAL_TASK_STATES.has(task.status)) throw new TaskNotCancellableError();
    return this.updateTaskStatus(actor, taskId, "cancelled", { source: "control-plane" });
  }

  taskReference(actor, taskId) {
    const task = this.getTask(actor, taskId);
    return task ? createTaskReference(task) : null;
  }

  recordApproval(actor, { workspaceId, revisionId, renderTaskId, idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"), true);
    const revision = this.revisions.get(required(revisionId, "revisionId"));
    const renderTask = this.tasks.get(required(renderTaskId, "renderTaskId"));
    if (!revision || revision.workspaceId !== workspaceId || !renderTask || renderTask.workspaceId !== workspaceId) {
      throw new ResourceNotFoundError();
    }
    return this._idempotent(`approval:create:${workspaceId}`, idempotencyKey, { revisionId, renderTaskId }, () => {
      if (renderTask.type !== "render" || renderTask.revisionId !== revisionId || renderTask.status !== "succeeded") {
        throw new StaleRevisionError();
      }
      const approval = {
        id: `approval_${this.idFactory()}`,
        workspaceId,
        revisionId,
        renderTaskId,
        state: "approved",
        createdAt: this.clock()
      };
      this.approvals.set(approval.id, approval);
      this._record(actor, workspaceId, "approval.recorded", "approval", approval.id, { revisionId, renderTaskId });
      return approval;
    });
  }

  createExport(actor, { workspaceId, revisionId, renderTaskId, approvalId, profile = "default", idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const revision = this.revisions.get(required(revisionId, "revisionId"));
    const renderTask = this.tasks.get(required(renderTaskId, "renderTaskId"));
    const approval = this.approvals.get(required(approvalId, "approvalId"));
    if (!revision || revision.workspaceId !== workspaceId || !renderTask || renderTask.workspaceId !== workspaceId || !approval || approval.workspaceId !== workspaceId) {
      throw new ResourceNotFoundError();
    }
    return this._idempotent(`export:create:${workspaceId}`, idempotencyKey, { revisionId, renderTaskId, approvalId, profile }, () => {
      if (approval.state !== "approved" || approval.revisionId !== revisionId || approval.renderTaskId !== renderTaskId ||
          renderTask.revisionId !== revisionId || renderTask.type !== "render" || renderTask.status !== "succeeded") {
        throw new ApprovalRequiredError();
      }
      const exportRecord = {
        id: `export_${this.idFactory()}`,
        workspaceId,
        revisionId,
        renderTaskId,
        approvalId,
        profile: required(profile, "profile"),
        state: "queued",
        createdAt: this.clock()
      };
      this.exports.set(exportRecord.id, exportRecord);
      this._record(actor, workspaceId, "export.created", "export", exportRecord.id, { revisionId, renderTaskId, approvalId });
      return exportRecord;
    });
  }

  setExportDownload(actor, exportId, { downloadUrl, expiresAt } = {}) {
    const exportRecord = this.exports.get(required(exportId, "exportId"));
    if (!exportRecord) throw new ResourceNotFoundError();
    this._workspace(actor, exportRecord.workspaceId, true);
    if (!URL.canParse(downloadUrl) || new URL(downloadUrl).protocol !== "https:") throw new ValidationError("downloadUrl must be an HTTPS URL");
    exportRecord.state = "succeeded";
    exportRecord.downloadUrl = downloadUrl;
    exportRecord.downloadUrlExpiresAt = required(expiresAt, "expiresAt");
    this._record(actor, exportRecord.workspaceId, "export.succeeded", "export", exportRecord.id);
    return clone(exportRecord);
  }

  getExportDownload(actor, workspaceId, exportId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const exportRecord = this.exports.get(required(exportId, "exportId"));
    if (!exportRecord || exportRecord.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    if (exportRecord.state !== "succeeded" || !exportRecord.downloadUrl || !exportRecord.downloadUrlExpiresAt) {
      throw new DependencyUnavailableError();
    }
    return clone(exportRecord);
  }

  recordUsageReference(actor, { workspaceId, taskId = null, units, kind = "task", reference = null } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    if (!Number.isFinite(units) || units < 0) throw new ValidationError("units must be non-negative");
    if (taskId) {
      const task = this.tasks.get(taskId);
      if (!task || task.workspaceId !== workspaceId) throw new ResourceNotFoundError();
    }
    const usage = {
      id: `usage_${this.idFactory()}`,
      workspaceId,
      taskId,
      units,
      kind: required(kind, "kind"),
      reference,
      createdAt: this.clock()
    };
    this.usageReferences.push(usage);
    this._record(actor, workspaceId, "usage.recorded", "usage_reference", usage.id);
    return clone(usage);
  }

  listAuditRecords(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return this.auditRecords
      .filter((record) => record.workspaceId === workspaceId)
      .map((record) => sanitize(record));
  }

  listUsageReferences(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return clone(this.usageReferences.filter((record) => record.workspaceId === workspaceId));
  }
}

function taskForApi(task) {
  const result = clone(task);
  if (result.statusReference && Object.hasOwn(result.statusReference, "detail")) {
    result.statusReference.detail = projectTaskDetail(result.statusReference.detail);
  }
  return result;
}

function projectTaskDetail(detail) {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === "string") return { message: redactString(detail, 500) };
  const safe = sanitize(detail);
  if (!isPlainObject(safe)) return null;
  const nestedError = isPlainObject(safe.error) ? safe.error : {};
  const nestedDetails = isPlainObject(nestedError.details) ? nestedError.details : {};
  const candidates = { ...nestedDetails, ...nestedError, ...safe };
  const result = {};
  for (const field of TASK_DETAIL_FIELDS) {
    const value = candidates[field];
    if (field === "code" && typeof value === "string" && PUBLIC_ERROR_CODES.has(value)) result.code = value;
    else if (field === "message" && typeof value === "string") result.message = redactString(value, 500);
    else if (field === "retryable" && typeof value === "boolean") result.retryable = value;
    else if (["stage", "operation", "request_id"].includes(field) && typeof value === "string") result[field] = redactString(value, field === "request_id" ? 128 : 500);
    else if (["attempt", "provider_status"].includes(field) && typeof value === "number" && Number.isFinite(value)) result[field] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export { TASK_STATES, TERMINAL_TASK_STATES };
