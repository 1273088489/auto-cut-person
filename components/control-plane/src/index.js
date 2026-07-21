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
const TASK_DETAIL_FIELDS = new Set(["code", "message", "retryable", "stage", "percent", "operation", "attempt", "provider_status", "request_id"]);
const DEFAULT_GENERATION_CAPABILITIES = [{ provider: "deepseek", capabilities: [{ kind: "llm", models: ["deepseek-v4-flash"], operations: ["submit", "status", "result"], features: ["text_only", "structured_json", "non_streaming"], limits: { text_only: true, streaming: false } }] }, { provider: "agnes", capabilities: [{ kind: "video", models: ["agnes-video-v2.0"], operations: ["submit", "status", "result"], features: ["text_to_video", "image_to_video", "polling_only"], limits: { polling_only: true } }] }];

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
  constructor({ clock = nowIso, idFactory = () => randomUUID(), signObjectUrl = syntheticObjectSigner, objectStore = null, generationCapabilities = DEFAULT_GENERATION_CAPABILITIES } = {}) {
    this.clock = clock;
    this.idFactory = idFactory;
    this.objectStore = objectStore;
    this.signObjectUrl = objectStore
      ? ({ objectKey, purpose, contentType }) => purpose === "upload"
        ? objectStore.uploadUrl(objectKey, contentType ?? "application/octet-stream")
        : objectStore.downloadUrl(objectKey)
      : signObjectUrl;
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
    this.candidateReceipts = [];
    this.generationCapabilities = clone(generationCapabilities);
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

  createProject(actor, { workspaceId, name, description = "", brief = null, idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return this._idempotent(`project:create:${workspaceId}`, idempotencyKey, { name, description, brief }, () => {
      const project = {
        id: `project_${this.idFactory()}`,
        workspaceId,
        name: required(name, "name"),
        description: projectDescription(description),
        brief: normalizeBrief(brief),
        version: 1,
        createdAt: this.clock()
      };
      this.projects.set(project.id, project);
      this._record(actor, workspaceId, "project.created", "project", project.id);
      return project;
    });
  }

  updateProject(actor, { workspaceId, projectId, description, brief, expectedVersion, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const project = this.projects.get(required(projectId, "projectId"));
    if (!project || project.workspaceId !== workspace) throw new ResourceNotFoundError();
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw new ValidationError("expectedVersion is required");
    return this._idempotent(`project:update:${workspace}:${project.id}`, idempotencyKey, { description, brief, expectedVersion }, () => {
      if (project.version !== expectedVersion) throw new StaleRevisionError();
      project.description = projectDescription(description);
      project.brief = normalizeBrief(brief);
      project.version += 1;
      const revision = {
        id: `revision_${this.idFactory()}`, workspaceId: workspace, projectId: project.id,
        version: [...this.revisions.values()].filter((value) => value.projectId === project.id).length + 1,
        manifest: { description: project.description, brief: clone(project.brief) }, createdAt: this.clock()
      };
      this.revisions.set(revision.id, revision);
      project.currentRevision = { revisionId: revision.id, revisionVersion: revision.version, fencingToken: project.version };
      this._record(actor, workspace, "project.updated", "project", project.id, { revisionId: revision.id });
      return clone(project);
    });
  }

  createGenerationTask(actor, { workspaceId, projectId, operation, revisionId, revisionVersion, fencingToken, provider, storyboardTaskId = null, directionIndex = null, imageAssetId = null, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    if (!['description_suggestion', 'storyboard_generation', 'candidate_generation'].includes(operation)) throw new ValidationError("operation is invalid");
    const project = this.projects.get(required(projectId, "projectId"));
    const revision = this.revisions.get(required(revisionId, "revisionId"));
    if (!project || !revision || project.workspaceId !== workspace || revision.projectId !== project.id) throw new ResourceNotFoundError();
    if (!project.currentRevision || project.currentRevision.revisionId !== revision.id || project.currentRevision.revisionVersion !== revisionVersion || project.currentRevision.fencingToken !== fencingToken) throw new StaleRevisionError();
    if (!provider || typeof provider.provider !== 'string' || typeof provider.model !== 'string') throw new ValidationError("provider is invalid");
    if (!this.generationCapabilities.some((declaration) => declaration.provider === provider.provider && declaration.capabilities.some((capability) => capability.kind === (operation === "candidate_generation" ? "video" : "llm") && capability.models.includes(provider.model) && capability.operations.includes("submit")))) throw new ConflictError("provider capability is not declared", "UNSUPPORTED_CAPABILITY");
    const storyboardTask = storyboardTaskId === null ? null : this.tasks.get(storyboardTaskId);
    if (operation === 'candidate_generation' && (!storyboardTask || storyboardTask.workspaceId !== workspace || storyboardTask.operation !== 'storyboard_generation' || storyboardTask.status !== 'succeeded' || !Number.isInteger(directionIndex) || directionIndex < 0 || directionIndex > 2)) throw new ValidationError("candidate input is invalid");
    const imageAsset = imageAssetId === null ? null : this.assets.get(required(imageAssetId, "imageAssetId"));
    if (imageAsset && !isVerifiedPrivateImage(imageAsset, workspace, project.id)) throw new ValidationError("candidate image asset is invalid");
    const direction = operation === "candidate_generation" ? storyboardTask.effect?.storyboard?.directions?.[directionIndex] ?? null : null;
    const providerRequest = operation === "candidate_generation" ? {
      provider: provider.provider, model: provider.model, kind: "video", prompt: direction?.summary ?? "", duration_seconds: 5,
      ...(imageAsset ? { image_asset_id: imageAsset.id } : {})
    } : { provider: provider.provider, model: provider.model, kind: "text" };
    return this.createTask(actor, { workspaceId: workspace, projectId: project.id, revisionId: revision.id, type: 'generation', idempotencyKey,
      input: { operation, provider: { provider: provider.provider, model: provider.model }, providerRequest, storyboardTaskId, directionIndex, imageAssetId: imageAsset?.id ?? null, direction },
      generation: { operation, revisionVersion, fencingToken, storyboardTaskId, directionIndex, imageAssetId: imageAsset?.id ?? null } });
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

  listGenerationCapabilities(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return clone(this.generationCapabilities);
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
        projection: workflowProjection(manifest),
        createdAt: this.clock()
      };
      project.version += 1;
      this.revisions.set(revision.id, revision);
      project.currentRevision = {
        revisionId: revision.id,
        revisionVersion: revision.version,
        fencingToken: project.version
      };
      this._record(actor, workspaceId, "revision.created", "revision", revision.id, { projectId, version: revision.version });
      this._invalidateRevisionArtifacts(actor, workspaceId, projectId, revision.id);
      return revision;
    });
  }

  _isCurrentRevision(revision) {
    const project = this.projects.get(revision?.projectId);
    return Boolean(project && project.version === revision.version + 1);
  }

  _invalidateRevisionArtifacts(actor, workspaceId, projectId, currentRevisionId) {
    for (const task of this.tasks.values()) {
      if (task.workspaceId !== workspaceId || task.projectId !== projectId || task.revisionId === currentRevisionId || task.type !== "render") continue;
      if (!["queued", "in_progress", "succeeded"].includes(task.status)) continue;
      task.status = "expired";
      task.statusReference = {
        state: "expired",
        source: "control-plane",
        detail: { code: "STALE_REVISION", message: "Render invalidated by a newer revision", retryable: false },
        updatedAt: this.clock()
      };
      task.mediaAssetId = null;
      task.previewAssetId = null;
      task.updatedAt = this.clock();
      this._record(actor, workspaceId, "task.expired", "task", task.id, { reason: "stale_revision", revisionId: task.revisionId });
    }
    for (const approval of this.approvals.values()) {
      const approvalRevision = this.revisions.get(approval.revisionId);
      if (approval.workspaceId !== workspaceId || approvalRevision?.projectId !== projectId || approval.revisionId === currentRevisionId || !["approved", "rejected"].includes(approval.state)) continue;
      approval.state = "revoked";
      this._record(actor, workspaceId, "approval.revoked", "approval", approval.id, { reason: "stale_revision", revisionId: approval.revisionId });
    }
    for (const exportRecord of this.exports.values()) {
      const exportRevision = this.revisions.get(exportRecord.revisionId);
      if (exportRecord.workspaceId !== workspaceId || exportRevision?.projectId !== projectId || exportRecord.revisionId === currentRevisionId || exportRecord.state === "expired") continue;
      exportRecord.state = "expired";
      exportRecord.downloadUrl = null;
      exportRecord.downloadUrlExpiresAt = null;
      this._record(actor, workspaceId, "export.expired", "export", exportRecord.id, { reason: "stale_revision", revisionId: exportRecord.revisionId });
    }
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
      const assetId = `asset_${this.idFactory()}`;
      const asset = {
        id: assetId,
        workspaceId,
        projectId,
        kind: required(kind, "kind"),
        objectKey: uploadIntent && this.objectStore
          ? this.objectStore.key({ workspaceId, assetId })
          : (objectKey === null ? null : required(objectKey, "objectKey")),
        uploadIntent: clone(uploadIntent),
        metadata: clone(metadata),
        status: uploadIntent ? "pending_upload" : "ready",
        contentType: uploadIntent?.contentType ?? null,
        byteSize: uploadIntent?.byteSize ?? null,
        createdAt: this.clock()
      };
      if (asset.status === "pending_upload") {
        asset.uploadId = `upload_${asset.id}`;
        asset.uploadExpiresAt = expiresOneHourAfter(this.clock());
      }
      asset.media = mediaProjection(this, asset);
      this.assets.set(asset.id, asset);
      this._record(actor, workspaceId, "asset.created", "asset", asset.id);
      return assetForApi(this, asset);
    });
  }

  listAssets(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    return [...this.assets.values()]
      .filter((asset) => asset.workspaceId === workspace)
      .map((asset) => assetForApi(this, asset));
  }

  getAsset(actor, assetId, workspaceId = null) {
    const asset = this.assets.get(required(assetId, "assetId"));
    if (!asset) return null;
    if (workspaceId !== null && asset.workspaceId !== required(workspaceId, "workspaceId")) return null;
    this._workspace(actor, asset.workspaceId);
    return assetForApi(this, asset);
  }

  completeAssetUpload(actor, workspaceId, assetId, { etag = null, contentType = null, byteSize = null, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const asset = this.assets.get(required(assetId, "assetId"));
    if (!asset || asset.workspaceId !== workspace) throw new ResourceNotFoundError();
    const complete = (verified) => this._idempotent(`asset:complete:${workspace}:${asset.id}`, idempotencyKey, { etag, contentType, byteSize }, () => {
      if (!["pending_upload", "uploading"].includes(asset.status)) {
        if (asset.status === "ready") return assetForApi(this, asset);
        throw new ConflictError("asset upload is not active", "INVALID_STATE_TRANSITION");
      }
      if (verified) {
          if (asset.uploadIntent?.byteSize !== undefined && verified.byteSize !== asset.uploadIntent.byteSize) throw new ConflictError("uploaded object size does not match the upload intent", "UPLOAD_VERIFICATION_FAILED");
          if (asset.uploadIntent?.contentType && verified.contentType !== asset.uploadIntent.contentType) throw new ConflictError("uploaded object type does not match the upload intent", "UPLOAD_VERIFICATION_FAILED");
          asset.contentType = verified.contentType;
          asset.byteSize = verified.byteSize;
          asset.etag = verified.etag;
          asset.status = "ready";
          delete asset.uploadId;
          delete asset.uploadExpiresAt;
          delete asset.uploadIntent;
          asset.media = mediaProjection(this, asset);
          this._record(actor, workspace, "asset.upload_completed", "asset", asset.id);
        return assetForApi(this, asset);
      }
      if (contentType !== null) asset.contentType = required(contentType, "contentType");
      if (byteSize !== null) {
        if (!Number.isInteger(byteSize) || byteSize < 0) throw new ValidationError("byteSize must be a non-negative integer");
        asset.byteSize = byteSize;
      }
      asset.status = "ready";
      asset.etag = etag === null ? null : redactString(required(etag, "etag"), 512);
      delete asset.uploadId;
      delete asset.uploadExpiresAt;
      delete asset.uploadIntent;
      asset.media = mediaProjection(this, asset);
      this._record(actor, workspace, "asset.upload_completed", "asset", asset.id);
      return assetForApi(this, asset);
    });
    return this.objectStore && asset.objectKey && ["pending_upload", "uploading"].includes(asset.status)
      ? this.objectStore.head(asset.objectKey).then(complete)
      : complete(null);
  }

  abortAssetUpload(actor, workspaceId, assetId, { idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const asset = this.assets.get(required(assetId, "assetId"));
    if (!asset || asset.workspaceId !== workspace) throw new ResourceNotFoundError();
    return this._idempotent(`asset:abort:${workspace}:${asset.id}`, idempotencyKey, {}, () => {
      if (asset.status === "aborted") return assetForApi(this, asset);
      if (!["pending_upload", "uploading"].includes(asset.status)) {
        throw new ConflictError("asset upload is not active", "INVALID_STATE_TRANSITION");
      }
      asset.status = "aborted";
      delete asset.uploadId;
      delete asset.uploadExpiresAt;
      delete asset.uploadIntent;
      delete asset.media;
      this._record(actor, workspace, "asset.upload_aborted", "asset", asset.id);
      return assetForApi(this, asset);
    });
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
    input = {},
    progress = null,
    stages = [],
    mediaAssetId = null,
    previewAssetId = null,
    generation = null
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
    for (const [field, assetId] of [["mediaAssetId", mediaAssetId], ["previewAssetId", previewAssetId]]) {
      if (assetId === null) continue;
      const asset = this.assets.get(required(assetId, field));
      if (!asset || asset.workspaceId !== workspaceId || (projectId && asset.projectId !== projectId)) throw new ResourceNotFoundError();
    }
    if (type === "render" && (this.objectStore || input.profile !== undefined)) {
      const sourceAssetId = input?.source_asset_id ?? input?.asset_id;
      if (typeof sourceAssetId !== "string") throw new ValidationError("render tasks require source_asset_id");
      const source = this.assets.get(sourceAssetId);
      if (!isPermittedRenderSource(this, source, { workspaceId, projectId, revisionId })) throw new ConflictError("render source asset is not verified", "INVALID_REQUEST");
      if (input.profile !== "vertical") throw new ValidationError("render profile must be vertical");
    }
    if (type === "render" && revisionId !== null && !this._isCurrentRevision(this.revisions.get(revisionId))) {
      throw new StaleRevisionError();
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
        progress: progress === null ? null : taskProgress(progress),
        stages: taskStages(stages),
        mediaAssetId: mediaAssetId === null ? null : required(mediaAssetId, "mediaAssetId"),
        previewAssetId: previewAssetId === null ? null : required(previewAssetId, "previewAssetId"),
        operation: generation?.operation ?? null,
        revisionVersion: generation?.revisionVersion ?? null,
        fencingToken: generation?.fencingToken ?? null,
        storyboardTaskId: generation?.storyboardTaskId ?? null,
        directionIndex: generation?.directionIndex ?? null,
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

  getTaskInWorkspace(actor, workspaceId, taskId) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task || task.workspaceId !== required(workspaceId, "workspaceId")) return null;
    this._workspace(actor, task.workspaceId);
    return taskForApi(task);
  }

  listTasks(actor, workspaceId) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    return [...this.tasks.values()].filter((task) => task.workspaceId === workspaceId).map(taskForApi);
  }

  setTaskProjection(actor, taskId, { progress = null, stages = [], mediaAssetId = null, previewAssetId = null } = {}) {
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task) throw new ResourceNotFoundError();
    this._workspace(actor, task.workspaceId, true);
    if (task.type === "render" && task.revisionId && !this._isCurrentRevision(this.revisions.get(task.revisionId))) {
      throw new StaleRevisionError();
    }
    task.progress = progress === null ? null : taskProgress(progress);
    task.stages = taskStages(stages);
    for (const [field, assetId] of [["mediaAssetId", mediaAssetId], ["previewAssetId", previewAssetId]]) {
      if (assetId === null) {
        task[field] = null;
        continue;
      }
      const asset = this.assets.get(required(assetId, field));
      if (!asset || asset.workspaceId !== task.workspaceId) throw new ResourceNotFoundError();
      task[field] = asset.id;
    }
    task.updatedAt = this.clock();
    return taskForApi(task);
  }

  retryTask(actor, workspaceId, taskId, { idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const original = this.tasks.get(required(taskId, "taskId"));
    if (!original || original.workspaceId !== workspace) throw new ResourceNotFoundError();
    if (original.type === "render" && original.revisionId && !this._isCurrentRevision(this.revisions.get(original.revisionId))) {
      throw new StaleRevisionError();
    }
    return this._idempotent(`task:retry:${workspace}:${original.id}`, idempotencyKey, { taskId: original.id }, () => {
      if (!["failed", "expired"].includes(original.status) || original.retryCount >= original.maxRetries) {
        throw new ConflictError("task is not retryable", "INVALID_STATE_TRANSITION");
      }
      original.retryCount += 1;
      const retry = {
        id: `task_${this.idFactory()}`,
        workspaceId: original.workspaceId,
        projectId: original.projectId,
        revisionId: original.revisionId,
        templateId: original.templateId,
        parentTaskId: original.id,
        type: original.type,
        timeoutSeconds: original.timeoutSeconds,
        maxRetries: original.maxRetries,
        retryCount: original.retryCount,
        attempt: original.attempt + 1,
        status: "queued",
        statusReference: { state: "queued", source: "control-plane", updatedAt: this.clock() },
        input: clone(original.input),
        progress: null,
        stages: clone(original.stages ?? []),
        mediaAssetId: original.mediaAssetId ?? null,
        previewAssetId: original.previewAssetId ?? null,
        createdAt: this.clock(),
        updatedAt: this.clock()
      };
      this.tasks.set(retry.id, retry);
      this._record(actor, workspace, "task.retried", "task", retry.id, { parentTaskId: original.id, attempt: retry.attempt });
      return taskForApi(retry);
    });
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
    if (safeDetail?.stage && Number.isInteger(safeDetail.percent)) {
      task.progress = { stageId: safeDetail.stage, percent: safeDetail.percent };
      if (safeDetail.message) task.progress.message = safeDetail.message;
    }
    task.updatedAt = this.clock();
    this._record(actor, task.workspaceId, `task.${nextState}`, "task", task.id, { source: safeSource, detail: safeDetail });
    return taskForApi(task);
  }

  claimTask({ workspaceId = null, workerId, taskType = "generation", leaseSeconds = 60 } = {}) {
    const worker = required(workerId, "workerId");
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1) throw new ValidationError("leaseSeconds is invalid");
    const task = [...this.tasks.values()].find((value) => value.type === taskType && value.status === "queued" && (workspaceId === null || value.workspaceId === workspaceId));
    if (!task) return null;
    task.status = "in_progress";
    task.leaseOwner = worker;
    task.leaseToken = (task.leaseToken ?? 0) + 1;
    task.leaseExpiresAt = new Date(new Date(this.clock()).getTime() + leaseSeconds * 1000).toISOString();
    task.updatedAt = this.clock();
    const lease = { ...taskForApi(task), leaseOwner: worker, leaseToken: String(task.leaseToken), leaseExpiresAt: task.leaseExpiresAt };
    if (task.operation === "candidate_generation" && task.input.imageAssetId) {
      const image = this.assets.get(task.input.imageAssetId);
      lease.input.providerRequest.image = this.signObjectUrl({ assetId: image.id, objectKey: image.objectKey, purpose: "generation-input", expiresAt: expiresOneHourAfter(this.clock()) });
      delete lease.input.providerRequest.image_asset_id;
    }
    return lease;
  }

  completeTaskLease({ workspaceId, taskId, workerId, leaseToken, state, result = null, error = null } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const task = this.tasks.get(required(taskId, "taskId"));
    if (!task || task.workspaceId !== workspace || task.status !== "in_progress" || task.leaseOwner !== required(workerId, "workerId") || String(task.leaseToken) !== String(leaseToken) || Date.parse(task.leaseExpiresAt) <= Date.parse(this.clock())) throw new ConflictError("task lease is stale", "INVALID_STATE_TRANSITION");
    if (!TERMINAL_TASK_STATES.has(state)) throw new ValidationError("lease completion requires a terminal state");
    let effect = null;
    let candidateReceiptRecord = null;
    if (state === "succeeded" && task.operation) {
      effect = memoryGenerationEffect(task, result);
      const project = this.projects.get(task.projectId);
      if (!project || !project.currentRevision || project.currentRevision.revisionId !== task.revisionId || project.currentRevision.revisionVersion !== task.revisionVersion || project.currentRevision.fencingToken !== task.fencingToken) throw new StaleRevisionError();
      if (effect.kind === "candidate_asset") {
        const assetId = `asset_${this.idFactory()}`;
        const receiptId = `candidate_receipt_${this.idFactory()}`;
        const candidateReceipt = privateCandidateReceipt(result.receipt, workspace);
        this.assets.set(assetId, { id: assetId, workspaceId: workspace, projectId: task.projectId, kind: "video", objectKey: candidateReceipt.objectKey, metadata: { candidate: clone(effect._candidate), media: candidateReceipt.media }, status: "ready", contentType: candidateReceipt.contentType, byteSize: candidateReceipt.byteSize, etag: candidateReceipt.etag, createdAt: this.clock() });
        effect = { kind: "candidate_asset", candidate_asset_id: assetId, receipt_id: receiptId, revision_id: null, revision_version: project.version, fencing_token: project.version + 1, storyboard_task_id: task.storyboardTaskId, direction_index: task.directionIndex };
        candidateReceiptRecord = { id: receiptId, workspaceId: workspace, taskId: task.id, assetId, storyboardTaskId: task.storyboardTaskId, directionIndex: task.directionIndex, receipt: clone(result.receipt) };
      }
      const manifest = memoryGenerationManifest(effect);
      const revision = { id: `revision_${this.idFactory()}`, workspaceId: workspace, projectId: task.projectId,
        version: [...this.revisions.values()].filter((value) => value.projectId === task.projectId).length + 1,
        manifest, projection: workflowProjection(manifest), createdAt: this.clock() };
      this.revisions.set(revision.id, revision);
      if (effect?.kind === "candidate_asset") {
        effect.revision_id = revision.id;
        candidateReceiptRecord.revisionId = revision.id;
        this.candidateReceipts.push(candidateReceiptRecord);
      }
      project.version += 1;
      project.currentRevision = { revisionId: revision.id, revisionVersion: revision.version, fencingToken: project.version };
    }
    task.status = state;
    task.effect = effect;
    task.result = effect;
    task.error = state === "succeeded" ? null : projectTaskDetail(error);
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.updatedAt = this.clock();
    this._record({ userId: workerId }, workspace, `task.${state}`, "task", task.id, { leaseToken: String(leaseToken) });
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

  recordApproval(actor, { workspaceId, revisionId, renderTaskId, decision = "approved", idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"), true);
    const revision = this.revisions.get(required(revisionId, "revisionId"));
    const renderTask = this.tasks.get(required(renderTaskId, "renderTaskId"));
    if (!revision || revision.workspaceId !== workspaceId || !renderTask || renderTask.workspaceId !== workspaceId) {
      throw new ResourceNotFoundError();
    }
    if (!this._isCurrentRevision(revision)) throw new StaleRevisionError();
    if (!["approved", "rejected"].includes(decision)) throw new ValidationError("decision is invalid");
    return this._idempotent(`approval:create:${workspaceId}`, idempotencyKey, { revisionId, renderTaskId, decision }, () => {
      if (renderTask.type !== "render" || renderTask.revisionId !== revisionId || renderTask.status !== "succeeded") {
        throw new StaleRevisionError();
      }
      const existing = [...this.approvals.values()].find((approval) => approval.workspaceId === workspaceId && approval.revisionId === revisionId && approval.renderTaskId === renderTaskId && ["approved", "rejected"].includes(approval.state));
      if (existing) throw new ConflictError("An approval decision already exists for this render", "INVALID_STATE_TRANSITION");
      const approval = {
        id: `approval_${this.idFactory()}`,
        workspaceId,
        revisionId,
        renderTaskId,
        state: decision,
        decidedBySubjectId: actor.userId,
        createdAt: this.clock()
      };
      this.approvals.set(approval.id, approval);
      this._record(actor, workspaceId, `approval.${decision}`, "approval", approval.id, { revisionId, renderTaskId, decidedBySubjectId: actor.userId });
      return approval;
    });
  }

  listApprovals(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    return [...this.approvals.values()].filter((approval) => approval.workspaceId === workspace).map(clone);
  }

  getApproval(actor, workspaceId, approvalId) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const approval = this.approvals.get(required(approvalId, "approvalId"));
    if (!approval || approval.workspaceId !== workspace) throw new ResourceNotFoundError();
    return clone(approval);
  }

  createExport(actor, { workspaceId, revisionId, renderTaskId, approvalId, profile = "default", idempotencyKey } = {}) {
    this._workspace(actor, required(workspaceId, "workspaceId"));
    const revision = this.revisions.get(required(revisionId, "revisionId"));
    const renderTask = this.tasks.get(required(renderTaskId, "renderTaskId"));
    const approval = this.approvals.get(required(approvalId, "approvalId"));
    if (!revision || revision.workspaceId !== workspaceId || !renderTask || renderTask.workspaceId !== workspaceId || !approval || approval.workspaceId !== workspaceId) {
      throw new ResourceNotFoundError();
    }
    const approverRole = approval.decidedBySubjectId ? this.getWorkspaceRole(approval.decidedBySubjectId, workspaceId) : null;
    if (approval.state !== "approved" || !["owner", "admin"].includes(approverRole) || !this._isCurrentRevision(revision) || approval.revisionId !== revisionId || approval.renderTaskId !== renderTaskId ||
        renderTask.revisionId !== revisionId || renderTask.type !== "render" || renderTask.status !== "succeeded") {
      throw new ApprovalRequiredError();
    }
    return this._idempotent(`export:create:${workspaceId}`, idempotencyKey, { revisionId, renderTaskId, approvalId, profile }, () => {
      if (approval.state !== "approved" || !["owner", "admin"].includes(approverRole) || !this._isCurrentRevision(revision) || approval.revisionId !== revisionId || approval.renderTaskId !== renderTaskId ||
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
        state: this.objectStore && renderTask.previewAssetId && this.assets.get(renderTask.previewAssetId)?.objectKey ? "succeeded" : "queued",
        createdAt: this.clock()
      };
      if (exportRecord.state === "succeeded") {
        const output = this.assets.get(renderTask.previewAssetId);
        exportRecord.downloadUrl = this.objectStore.downloadUrl(output.objectKey);
        exportRecord.downloadUrlExpiresAt = expiresOneHourAfter(this.clock());
      }
      this.exports.set(exportRecord.id, exportRecord);
      this._record(actor, workspaceId, "export.created", "export", exportRecord.id, { revisionId, renderTaskId, approvalId });
      return exportRecord;
    });
  }

  setExportDownload(actor, exportId, { downloadUrl, expiresAt } = {}) {
    const exportRecord = this.exports.get(required(exportId, "exportId"));
    if (!exportRecord) throw new ResourceNotFoundError();
    this._workspace(actor, exportRecord.workspaceId, true);
    const revision = this.revisions.get(exportRecord.revisionId);
    const approval = this.approvals.get(exportRecord.approvalId);
    const renderTask = this.tasks.get(exportRecord.renderTaskId);
    if (!revision || !approval || !renderTask || !this._isCurrentRevision(revision) || approval.state !== "approved" || !["owner", "admin"].includes(this.getWorkspaceRole(approval.decidedBySubjectId, exportRecord.workspaceId)) || renderTask.status !== "succeeded") {
      throw new ApprovalRequiredError();
    }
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
    const revision = this.revisions.get(exportRecord.revisionId);
    const approval = this.approvals.get(exportRecord.approvalId);
    const renderTask = this.tasks.get(exportRecord.renderTaskId);
    if (!revision || !approval || !renderTask || !this._isCurrentRevision(revision) || approval.state !== "approved" || !["owner", "admin"].includes(this.getWorkspaceRole(approval.decidedBySubjectId, workspaceId)) || renderTask.status !== "succeeded") {
      throw new ApprovalRequiredError();
    }
    if (exportRecord.state !== "succeeded" || !exportRecord.downloadUrl || !exportRecord.downloadUrlExpiresAt) {
      throw new DependencyUnavailableError();
    }
    if (Date.parse(exportRecord.downloadUrlExpiresAt) <= Date.parse(this.clock())) {
      const output = renderTask.previewAssetId ? this.assets.get(renderTask.previewAssetId) : null;
      if (!this.objectStore || !output?.objectKey) throw new DependencyUnavailableError();
      exportRecord.downloadUrl = this.objectStore.downloadUrl(output.objectKey);
      exportRecord.downloadUrlExpiresAt = expiresOneHourAfter(this.clock());
    }
    return clone(exportRecord);
  }

  listExports(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    return [...this.exports.values()].filter((record) => record.workspaceId === workspace).map(clone);
  }

  getExport(actor, workspaceId, exportId) {
    const workspace = required(workspaceId, "workspaceId");
    this._workspace(actor, workspace);
    const record = this.exports.get(required(exportId, "exportId"));
    if (!record || record.workspaceId !== workspace) throw new ResourceNotFoundError();
    return clone(record);
  }

  getExportStatus(actor, workspaceId, exportId) {
    return this.getExport(actor, workspaceId, exportId);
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

function taskProgress(progress) {
  if (!isPlainObject(progress)) throw new ValidationError("progress must be an object");
  const stageId = required(progress.stageId ?? progress.stage_id, "progress.stageId");
  const percent = progress.percent;
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new ValidationError("progress.percent is invalid");
  const result = { stageId, percent };
  if (progress.message !== undefined) result.message = redactString(String(progress.message), 1000);
  return result;
}

function taskStages(stages) {
  if (!Array.isArray(stages)) throw new ValidationError("stages must be an array");
  return stages.map((stage) => {
    if (!isPlainObject(stage)) throw new ValidationError("stage must be an object");
    const id = required(stage.id, "stage.id");
    const label = required(stage.label, "stage.label");
    if (!["pending", "active", "complete", "failed"].includes(stage.state)) throw new ValidationError("stage.state is invalid");
    const result = { id, label: redactString(label, 200), state: stage.state };
    if (stage.percent !== undefined) {
      if (!Number.isInteger(stage.percent) || stage.percent < 0 || stage.percent > 100) throw new ValidationError("stage.percent is invalid");
      result.percent = stage.percent;
    }
    return result;
  });
}

function workflowProjection(manifest) {
  const source = isPlainObject(manifest?.projection) ? manifest.projection : manifest;
  if (!isPlainObject(source)) return undefined;
  const scenes = Array.isArray(source.scenes) ? source.scenes.filter(isPlainObject).map((scene) => ({
    id: boundedRequired(scene.id, "scene.id", 128),
    purpose: boundedRequired(scene.purpose, "scene.purpose", 100),
    duration: boundedRequired(scene.duration, "scene.duration", 50),
    visual: redactString(String(scene.visual ?? ""), 2000),
    narration: redactString(String(scene.narration ?? ""), 2000)
  })) : [];
  const candidates = Array.isArray(source.candidates) ? source.candidates.filter(isPlainObject).map((candidate) => ({
    id: boundedRequired(candidate.id, "candidate.id", 128),
    name: redactString(String(candidate.name ?? ""), 200),
    summary: redactString(String(candidate.summary ?? ""), 2000),
    duration: redactString(String(candidate.duration ?? ""), 50),
    mood: redactString(String(candidate.mood ?? ""), 100)
  })) : [];
  if (scenes.length === 0 && candidates.length === 0 && source.selectedCandidateId === undefined && source.selected_candidate_id === undefined && source.renderTaskId === undefined && source.render_task_id === undefined) return undefined;
  return {
    scenes,
    candidates,
    selectedCandidateId: optionalBoundedId(source.selectedCandidateId ?? source.selected_candidate_id, "selectedCandidateId"),
    renderTaskId: optionalBoundedId(source.renderTaskId ?? source.render_task_id, "renderTaskId")
  };
}

function boundedRequired(value, field, maxLength) {
  const result = required(value, field);
  if (result.length > maxLength) throw new ValidationError(`${field} is too long`);
  return result;
}

function projectDescription(value) {
  if (typeof value !== "string" || value.length > 2000) throw new ValidationError("description is invalid");
  return value;
}

function normalizeBrief(value) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) throw new ValidationError("brief must be an object");
  const category = (name) => {
    const source = value[name];
    if (!isPlainObject(source) || typeof source.value !== "string" || source.value.length < 1 || source.value.length > 100) throw new ValidationError(`brief.${name} is invalid`);
    if (source.value === "custom") {
      if (typeof source.customLabel !== "string" || source.customLabel.length < 1 || source.customLabel.length > 100) throw new ValidationError(`brief.${name}.customLabel is invalid`);
      return { value: source.value, customLabel: source.customLabel };
    }
    if (source.customLabel !== undefined) throw new ValidationError(`brief.${name}.customLabel is invalid`);
    return { value: source.value };
  };
  const result = { industry: category("industry"), creativePurpose: category("creativePurpose") };
  for (const [input, output, max] of [["targetAudience", "targetAudience", 1000], ["primaryMessage", "primaryMessage", 1000]]) {
    if (typeof value[input] !== "string" || value[input].length < 1 || value[input].length > max) throw new ValidationError(`brief.${input} is invalid`);
    result[output] = value[input];
  }
  return result;
}

function memoryGenerationEffect(task, result) {
  if (!isPlainObject(result)) throw new ValidationError("generation result must be an object");
  if (task.operation === "description_suggestion") {
    const suggestion = result.suggestion ?? result;
    if (!isPlainObject(suggestion) || typeof suggestion.base_description !== "string" || suggestion.base_description.length > 2000 || typeof suggestion.suggested_description !== "string" || suggestion.suggested_description.length < 1 || suggestion.suggested_description.length > 2000) throw new ValidationError("description suggestion is invalid");
    return { kind: "description_suggestion", suggestion: { base_description: suggestion.base_description, suggested_description: suggestion.suggested_description } };
  }
  if (task.operation === "candidate_generation") {
    const candidate = result.candidate;
    if (!isPlainObject(candidate) || typeof candidate.name !== "string" || typeof candidate.summary !== "string" || typeof candidate.duration !== "string" || typeof candidate.mood !== "string" || !isPlainObject(result.receipt)) throw new ValidationError("candidate result is invalid");
    return { kind: "candidate_asset", _candidate: candidate };
  }
  const storyboard = result.storyboard ?? result;
  if (task.operation !== "storyboard_generation" || !isPlainObject(storyboard) || !Array.isArray(storyboard.scenes) || storyboard.scenes.length !== 4 || !Array.isArray(storyboard.directions) || storyboard.directions.length !== 3) throw new ValidationError("storyboard result requires four scenes and three directions");
  return { kind: "storyboard", storyboard: clone(storyboard) };
}

function memoryGenerationManifest(effect) {
  if (effect.kind === "description_suggestion") return { description_suggestion: effect.suggestion };
  if (effect.kind === "candidate_asset") return { projection: { scenes: [], candidates: [{ id: effect.candidate_asset_id, name: "candidate", summary: "", duration: "", mood: "" }], selectedCandidateId: effect.candidate_asset_id } };
  return { projection: { scenes: effect.storyboard.scenes.map((scene, index) => ({ id: `scene-${index + 1}`, purpose: scene.purpose, duration: `${scene.duration_seconds}s`, visual: scene.visual, narration: scene.narration })), candidates: effect.storyboard.directions.map((direction, index) => ({ id: `direction-${index + 1}`, name: direction.label, summary: direction.summary, duration: "", mood: direction.mood })) } };
}

function optionalBoundedId(value, field) {
  return value === undefined || value === null ? null : boundedRequired(value, field, 128);
}

function captionLanguage(value) {
  if (typeof value !== "string") return "zh-CN";
  const language = value.trim().slice(0, 35);
  return language.length >= 2 ? language : "zh-CN";
}

function expiresOneHourAfter(timestamp) {
  return new Date(new Date(timestamp).getTime() + 60 * 60 * 1000).toISOString();
}

function syntheticObjectSigner({ assetId, purpose, index = null, expiresAt }) {
  const suffix = index === null ? "" : `-${index}`;
  const path = encodeURIComponent(assetId);
  return `https://objects.auto-cut.invalid/${purpose}/${path}${suffix}?expires=${encodeURIComponent(expiresAt)}`;
}

function mediaProjection(controlPlane, asset) {
  if (asset.kind !== "video" || asset.status !== "ready") return undefined;
  const source = isPlainObject(asset.metadata?.media) ? asset.metadata.media : asset.metadata ?? {};
  const expiresAt = expiresOneHourAfter(controlPlane.clock());
  const contentType = asset.contentType ?? (typeof source.contentType === "string" ? source.contentType : "video/mp4");
  const width = Number.isInteger(source.width) && source.width > 0 ? source.width : 1080;
  const height = Number.isInteger(source.height) && source.height > 0 ? source.height : 1920;
  const durationMs = Number.isInteger(source.durationMs ?? source.duration_ms) && (source.durationMs ?? source.duration_ms) >= 0
    ? (source.durationMs ?? source.duration_ms) : 1000;
  const captions = Array.isArray(source.captions) ? source.captions.filter(isPlainObject).map((caption, index) => ({
    url: controlPlane.signObjectUrl({ assetId: asset.id, objectKey: caption.objectKey ?? asset.objectKey, purpose: "captions", index, expiresAt }),
    expiresAt,
    language: captionLanguage(caption.language),
    kind: ["subtitles", "captions", "descriptions"].includes(caption.kind) ? caption.kind : "subtitles",
    label: typeof caption.label === "string" && caption.label.trim() ? caption.label.slice(0, 100) : "字幕"
  })) : [];
  return {
    previewUrl: controlPlane.signObjectUrl({ assetId: asset.id, objectKey: asset.objectKey, purpose: "preview", expiresAt }),
    expiresAt,
    contentType,
    dimensions: { width, height },
    durationMs,
    captions
  };
}

function isVerifiedPrivateImage(asset, workspaceId, projectId) {
  return Boolean(asset && asset.workspaceId === workspaceId && asset.projectId === projectId &&
    asset.kind === "image" && asset.status === "ready" && isPrivateObjectKey(asset.objectKey, workspaceId) &&
    typeof asset.contentType === "string" && /^image\/[a-z0-9.+-]+$/i.test(asset.contentType));
}

function isPermittedRenderSource(controlPlane, asset, { workspaceId, projectId, revisionId }) {
  if (!asset || asset.workspaceId !== workspaceId || asset.projectId !== projectId || asset.kind !== "video" ||
      asset.status !== "ready" || !isPrivateObjectKey(asset.objectKey, workspaceId) ||
      asset.contentType !== "video/mp4" || !Number.isInteger(asset.byteSize) || asset.byteSize < 1) return false;
  const candidateReceipt = controlPlane.candidateReceipts.find((receipt) => receipt.workspaceId === workspaceId && receipt.assetId === asset.id);
  if (!candidateReceipt) return true;
  const revision = controlPlane.revisions.get(revisionId);
  return candidateReceipt.revisionId === revisionId && workflowProjection(revision?.manifest)?.selectedCandidateId === asset.id;
}

function isPrivateObjectKey(value, workspaceId) {
  return typeof value === "string" && value.startsWith(`private/${workspaceId}/`) && !value.includes("?") && !value.includes("://");
}

function privateCandidateReceipt(receipt, workspaceId) {
  if (!isPlainObject(receipt)) throw new ValidationError("candidate receipt is invalid");
  const objectKey = receipt.object_key ?? receipt.objectKey;
  const contentType = receipt.mime_type ?? receipt.content_type ?? receipt.contentType;
  const byteSize = receipt.byte_size ?? receipt.byteSize;
  const sha256 = receipt.sha256;
  const access = receipt.access;
  if (!isPrivateObjectKey(objectKey, workspaceId) || contentType !== "video/mp4" || !Number.isInteger(byteSize) || byteSize < 1 ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256) || access !== "private") {
    throw new ValidationError("candidate receipt is invalid");
  }
  const media = isPlainObject(receipt.media) ? receipt.media : {};
  return { objectKey, contentType, byteSize, etag: typeof receipt.etag === "string" ? redactString(receipt.etag, 512) : null, media };
}

function assetForApi(controlPlane, asset) {
  const result = clone(asset);
  delete result.objectKey;
  delete result.uploadIntent;
  delete result.uploadId;
  delete result.uploadExpiresAt;
  delete result.etag;
  delete result.media;
  if (asset.status === "pending_upload" || asset.status === "uploading") {
    const now = controlPlane.clock();
    if (!asset.uploadExpiresAt || Date.parse(asset.uploadExpiresAt) <= Date.parse(now)) {
      asset.uploadExpiresAt = expiresOneHourAfter(now);
    }
    result.upload = {
      uploadId: asset.uploadId,
      uploadUrl: controlPlane.signObjectUrl({ assetId: asset.id, objectKey: asset.objectKey, purpose: "upload", contentType: asset.contentType, expiresAt: asset.uploadExpiresAt }),
      method: "PUT",
      headers: { "Content-Type": asset.contentType ?? "application/octet-stream" },
      expiresAt: asset.uploadExpiresAt
    };
  }
  if (asset.kind === "video" && asset.status === "ready") {
    const now = controlPlane.clock();
    if (!asset.media || Date.parse(asset.media.expiresAt) <= Date.parse(now)) {
      asset.media = mediaProjection(controlPlane, asset);
    }
    result.media = clone(asset.media);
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
    else if (field === "percent" && Number.isInteger(value) && value >= 0 && value <= 100) result.percent = value;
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
