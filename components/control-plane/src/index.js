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
  constructor(message, code) {
    super(message);
    this.name = "ControlPlaneError";
    this.code = code;
  }

  toContract() {
    const publicCode = {
      WORKSPACE_ACCESS_DENIED: "PERMISSION_DENIED",
      VALIDATION_ERROR: "INVALID_REQUEST",
      CONFLICT: "INVALID_REQUEST"
    }[this.code] ?? "INTERNAL_ERROR";
    return sanitizeErrorContract({ code: publicCode, message: this.message, retryable: false });
  }
}

export class UnauthorizedError extends ControlPlaneError {
  constructor() {
    super("workspace access is not authorized", "WORKSPACE_ACCESS_DENIED");
    this.name = "UnauthorizedError";
  }
}

export class ValidationError extends ControlPlaneError {
  constructor(message) {
    super(message, "VALIDATION_ERROR");
    this.name = "ValidationError";
  }
}

export class ConflictError extends ControlPlaneError {
  constructor(message) {
    super(message, "CONFLICT");
    this.name = "ConflictError";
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
 * Minimal persistence boundary used by the API layer and tests. A PostgreSQL
 * implementation can preserve these method contracts without exposing its
 * driver or provider integrations to callers.
 */
export class ControlPlane {
  constructor({ clock = nowIso, idFactory = () => randomUUID() } = {}) {
    this.clock = clock;
    this.idFactory = idFactory;
    this.workspaces = new Map();
    this.memberships = new Map();
    this.projects = new Map();
    this.assets = new Map();
    this.templates = new Map();
    this.tasks = new Map();
    this.taskKeys = new Map();
    this.auditRecords = [];
    this.usageReferences = [];
  }

  _actor(actor) {
    return { userId: required(actor?.userId, "actor.userId") };
  }

  _workspace(actor, workspaceId, role = null) {
    const principal = this._actor(actor);
    const workspace = this.workspaces.get(workspaceId);
    const membership = this.memberships.get(`${workspaceId}:${principal.userId}`);
    if (!workspace || !membership || (role && !["owner", "admin"].includes(membership.role))) {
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

  createWorkspace(actor, { name, id } = {}) {
    const principal = this._actor(actor);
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
    return clone(workspace);
  }

  getWorkspace(actor, workspaceId) {
    const id = required(workspaceId, "workspaceId");
    this._workspace(actor, id);
    return clone(this.workspaces.get(id));
  }

  addWorkspaceMember(actor, { workspaceId, userId, role = "member" } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"), "admin");
    const memberId = required(userId, "userId");
    if (!["admin", "member", "viewer"].includes(role)) throw new ValidationError("invalid role");
    const membership = { workspaceId, userId: memberId, role, createdAt: this.clock() };
    this.memberships.set(`${workspaceId}:${memberId}`, membership);
    this._record(actor, workspaceId, "workspace.member_added", "membership", `${workspaceId}:${memberId}`);
    return clone(membership);
  }

  createProject(actor, { workspaceId, name, description = "" } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const project = {
      id: `project_${this.idFactory()}`,
      workspaceId,
      name: required(name, "name"),
      description,
      createdAt: this.clock()
    };
    this.projects.set(project.id, project);
    this._record(actor, workspaceId, "project.created", "project", project.id);
    return clone(project);
  }

  getProject(actor, projectId) {
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project) return null;
    this._workspace(actor, project.workspaceId);
    return clone(project);
  }

  createAsset(actor, { workspaceId, projectId, kind, objectKey, metadata = {} } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project || project.workspaceId !== workspaceId) throw new ValidationError("project is not in workspace");
    const asset = {
      id: `asset_${this.idFactory()}`,
      workspaceId,
      projectId,
      kind: required(kind, "kind"),
      objectKey: required(objectKey, "objectKey"),
      metadata: clone(metadata),
      createdAt: this.clock()
    };
    this.assets.set(asset.id, asset);
    this._record(actor, workspaceId, "asset.created", "asset", asset.id);
    return clone(asset);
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
    templateId = null,
    type,
    idempotencyKey,
    timeoutSeconds = 900,
    maxRetries = 3,
    input = {}
  } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const key = required(idempotencyKey, "idempotencyKey");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new ValidationError("timeoutSeconds must be a positive integer");
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new ValidationError("maxRetries must be a non-negative integer");
    if (projectId !== null) {
      const normalizedProjectId = required(projectId, "projectId");
      if (this.projects.get(normalizedProjectId)?.workspaceId !== workspaceId) throw new ValidationError("project is not in workspace");
      projectId = normalizedProjectId;
    }
    if (templateId !== null) {
      const normalizedTemplateId = required(templateId, "templateId");
      if (this.templates.get(normalizedTemplateId)?.workspaceId !== workspaceId) throw new ValidationError("template is not in workspace");
      templateId = normalizedTemplateId;
    }
    const indexKey = `${workspaceId}:${key}`;
    const existingId = this.taskKeys.get(indexKey);
    const fingerprint = JSON.stringify({ projectId, templateId, type, timeoutSeconds, maxRetries, input });
    if (existingId) {
      const existing = this.tasks.get(existingId);
      if (existing.requestFingerprint !== fingerprint) throw new ConflictError("idempotency key is already used with different input");
      return clone(existing);
    }
    const task = {
      id: `task_${this.idFactory()}`,
      workspaceId,
      projectId,
      templateId,
      type: required(type, "type"),
      idempotencyKey: key,
      timeoutSeconds,
      maxRetries,
      retryCount: 0,
      status: "queued",
      statusReference: { state: "queued", source: "control-plane", updatedAt: this.clock() },
      input: clone(input),
      requestFingerprint: fingerprint,
      createdAt: this.clock(),
      updatedAt: this.clock()
    };
    this.tasks.set(task.id, task);
    this.taskKeys.set(indexKey, task.id);
    this._record(actor, workspaceId, "task.created", "task", task.id, { idempotencyKey: key });
    return clone(task);
  }

  getTask(actor, taskId) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task) return null;
    this._workspace(actor, task.workspaceId);
    return taskForApi(task);
  }

  updateTaskStatus(actor, taskId, nextState, { source = "control-plane", detail = null } = {}) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task) return null;
    // State transitions are an internal control-plane operation. Restricting
    // them to workspace owners/admins prevents ordinary members from forging
    // provider or worker outcomes through the domain boundary.
    this._workspace(actor, task.workspaceId, "admin");
    if (!TASK_STATES.includes(nextState)) throw new ValidationError("invalid task state");
    if (task.status !== nextState && !TASK_STATE_TRANSITIONS[task.status].has(nextState)) {
      throw new ConflictError(`invalid task transition: ${task.status} -> ${nextState}`);
    }
    if (nextState === "queued" && task.status === "failed") {
      if (task.retryCount >= task.maxRetries) throw new ConflictError("retry limit exceeded");
      task.retryCount += 1;
    }
    const safeSource = redactString(required(source, "source"), 128);
    const safeDetail = projectTaskDetail(detail);
    task.status = nextState;
    task.statusReference = { state: nextState, source: safeSource, detail: safeDetail, updatedAt: this.clock() };
    task.updatedAt = this.clock();
    this._record(actor, task.workspaceId, `task.${nextState}`, "task", task.id, { source: safeSource, detail: safeDetail });
    return taskForApi(task);
  }

  taskReference(actor, taskId) {
    const task = this.getTask(actor, taskId);
    return task ? createTaskReference(task) : null;
  }

  recordUsageReference(actor, { workspaceId, taskId = null, units, kind = "task", reference = null } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    if (!Number.isFinite(units) || units < 0) throw new ValidationError("units must be non-negative");
    if (taskId) {
      const task = this.tasks.get(taskId);
      if (!task || task.workspaceId !== workspaceId) throw new ValidationError("task is not in workspace");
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

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export { TASK_STATES, TERMINAL_TASK_STATES };
