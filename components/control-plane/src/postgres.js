import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import {
  ApprovalRequiredError,
  ConflictError,
  DependencyUnavailableError,
  IdempotencyConflictError,
  ResourceNotFoundError,
  StaleRevisionError,
  TaskNotCancellableError,
  UnauthorizedError,
  ValidationError
} from "./index.js";
import { TASK_STATES, TERMINAL_TASK_STATES } from "./contracts.js";
import { runMigrations } from "./migrations.js";
import { redactString, sanitize, sanitizeErrorContract } from "../../contracts/security/v1/sanitizer.mjs";

const { Pool } = pg;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 250;
const TERMINAL_STATES = new Set(TERMINAL_TASK_STATES);
const TASK_DETAIL_FIELDS = new Set(["code", "message", "retryable", "stage", "percent", "operation", "attempt", "provider_status", "request_id"]);
const FORBIDDEN_PERSISTED_KEYS = new Set([
  "credentials", "password", "secret", "token", "apikey", "authorization",
  "headers", "providerheaders", "providerpayload", "providerresponse",
  "rawproviderresponse", "signedproviderurl", "signedurl", "resulturl"
]);
const DEFAULT_GENERATION_CAPABILITIES = [{ provider: "deepseek", capabilities: [{ kind: "llm", models: ["deepseek-v4-flash"], operations: ["submit", "status", "result"], features: ["text_only", "structured_json", "non_streaming"], limits: { text_only: true, streaming: false } }] }, { provider: "agnes", capabilities: [{ kind: "video", models: ["agnes-video-v2.0"], operations: ["submit", "status", "result"], features: ["text_to_video", "image_to_video", "polling_only"], limits: { polling_only: true } }] }];

export function createPostgresPool(config = {}) {
  return new Pool({
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    allowExitOnIdle: false,
    ...config
  });
}

export class PostgresControlPlane {
  constructor({
    pool = null,
    connection = null,
    poolOptions = {},
    migrations = {},
    idFactory = () => randomUUID(),
    clock = () => new Date().toISOString(),
    signObjectUrl = syntheticObjectSigner,
    objectStore = null,
    generationCapabilities = DEFAULT_GENERATION_CAPABILITIES
  } = {}) {
    if (pool && connection) throw new TypeError("Provide pool or connection, not both");
    this.pool = pool ?? createPostgresPool({ ...poolOptions, ...(connection ? { connectionString: connection } : {}) });
    this.migrations = migrations;
    this.idFactory = idFactory;
    this.clock = clock;
    this.objectStore = objectStore;
    this.signObjectUrl = objectStore
      ? ({ objectKey, purpose, contentType }) => purpose === "upload"
        ? objectStore.uploadUrl(objectKey, contentType ?? "application/octet-stream")
        : objectStore.downloadUrl(objectKey)
      : signObjectUrl;
    this.ready = false;
    this.generationCapabilities = structuredClone(generationCapabilities);
    this.startPromise = null;
    this.closePromise = null;
    this.pool.on("error", () => {
      this.ready = false;
    });
  }

  isReady() {
    return this.ready;
  }

  async start() {
    if (this.closePromise) throw new Error("PostgreSQL repository is closed");
    if (!this.startPromise) {
      this.startPromise = (async () => {
        await runMigrations(this.pool, this.migrations);
        await this.pool.query("SELECT 1 AS ready");
        this.ready = true;
      })().catch((error) => {
        this.ready = false;
        this.startPromise = null;
        throw error;
      });
    }
    await this.startPromise;
  }

  async checkHealth() {
    try {
      await this.pool.query("SELECT 1 AS ready");
      this.ready = true;
      return true;
    } catch {
      this.ready = false;
      return false;
    }
  }

  async close() {
    if (!this.closePromise) {
      this.ready = false;
      this.closePromise = this.pool.end();
    }
    await this.closePromise;
  }

  async _transaction(callback) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = pg_catalog, public");
      await client.query("SET LOCAL statement_timeout = '15s'");
      const value = await callback(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  _actor(actor) {
    return { userId: required(actor?.userId, "actor.userId") };
  }

  async _workspace(queryable, actor, workspaceId, elevated = false) {
    const principal = this._actor(actor);
    const result = await queryable.query(`
      SELECT w.id, w.name, w.created_at, m.role
      FROM workspaces w
      JOIN workspace_memberships m ON m.workspace_id = w.id
      WHERE w.id = $1 AND m.user_id = $2
    `, [workspaceId, principal.userId]);
    const row = result.rows[0];
    if (!row || (elevated && !["owner", "admin"].includes(row.role))) throw new UnauthorizedError();
    return { principal, workspace: workspaceRow(row), membership: { role: row.role } };
  }

  async _record(queryable, actor, workspaceId, action, entityType, entityId, metadata = {}) {
    const principal = this._actor(actor);
    await queryable.query(`
      INSERT INTO audit_records(id, workspace_id, actor_user_id, action, entity_type, entity_id, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
    `, [this.idFactory(), workspaceId, principal.userId, action, entityType, entityId, JSON.stringify(projectPersistableData(metadata))]);
  }

  async _idempotent({ tenantScope, workspaceId, operationScope, key, input, resourceType }, create) {
    if (key === undefined || key === null) return this._transaction(create);
    const normalizedKey = required(key, "idempotencyKey");
    const fingerprint = fingerprintValue(input);
    const readReceipt = async (queryable) => queryable.query(`
      SELECT request_fingerprint, resource_type, resource_id
      FROM idempotency_records
      WHERE tenant_scope = $1 AND operation_scope = $2 AND idempotency_key = $3
    `, [tenantScope, operationScope, normalizedKey]);

    try {
      return await this._transaction(async (client) => {
        const idempotencyLockKey = JSON.stringify([tenantScope, operationScope, normalizedKey]);
        await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
          [idempotencyLockKey]
        );
        const existing = await readReceipt(client);
        if (existing.rowCount === 1) {
          if (existing.rows[0].request_fingerprint !== fingerprint) throw new IdempotencyConflictError();
          return this._loadResource(client, existing.rows[0].resource_type, existing.rows[0].resource_id);
        }
        const value = await create(client);
        await client.query(`
          INSERT INTO idempotency_records(
            tenant_scope, workspace_id, operation_scope, idempotency_key,
            request_fingerprint, resource_type, resource_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [tenantScope, workspaceId, operationScope, normalizedKey, fingerprint, resourceType, value.id]);
        return value;
      });
    } catch (error) {
      if (error?.constraint !== "idempotency_records_pkey") throw error;
      const existing = await readReceipt(this.pool);
      if (existing.rowCount !== 1 || existing.rows[0].request_fingerprint !== fingerprint) {
        throw new IdempotencyConflictError();
      }
      return this._loadResource(this.pool, existing.rows[0].resource_type, existing.rows[0].resource_id);
    }
  }

  async _loadResource(queryable, resourceType, resourceId) {
    const loaders = {
      workspace: ["SELECT * FROM workspaces WHERE id = $1", workspaceRow],
      project: ["SELECT * FROM projects WHERE id = $1", projectRow],
      revision: ["SELECT * FROM revisions WHERE id = $1", revisionRow],
      asset: ["SELECT * FROM assets WHERE id = $1", (row) => assetForApi(this, assetRow(row))],
      task: ["SELECT * FROM tasks WHERE id = $1", taskRow],
      approval: ["SELECT * FROM approvals WHERE id = $1", approvalRow],
      export: ["SELECT * FROM exports WHERE id = $1", exportRow]
    };
    const loader = loaders[resourceType];
    if (!loader) throw new Error("Unknown idempotency resource type");
    const result = await queryable.query(loader[0], [resourceId]);
    if (result.rowCount !== 1) throw new Error("Idempotency resource is missing");
    return loader[1](result.rows[0]);
  }

  async createWorkspace(actor, { name, id, idempotencyKey } = {}) {
    const principal = this._actor(actor);
    const safeName = required(name, "name");
    return this._idempotent({
      tenantScope: `subject:${principal.userId}`,
      workspaceId: null,
      operationScope: "workspace.create",
      key: idempotencyKey,
      input: { name: safeName, id },
      resourceType: "workspace"
    }, async (client) => {
      const workspaceId = id ?? `ws_${this.idFactory()}`;
      const inserted = await client.query(`
        INSERT INTO workspaces(id, name) VALUES ($1, $2)
        RETURNING *
      `, [workspaceId, safeName]);
      await client.query(`
        INSERT INTO workspace_memberships(workspace_id, user_id, role)
        VALUES ($1, $2, 'owner')
      `, [workspaceId, principal.userId]);
      await this._record(client, principal, workspaceId, "workspace.created", "workspace", workspaceId);
      return workspaceRow(inserted.rows[0]);
    });
  }

  async getWorkspace(actor, workspaceId) {
    const id = required(workspaceId, "workspaceId");
    const { workspace } = await this._workspace(this.pool, actor, id);
    return workspace;
  }

  async addWorkspaceMember(actor, { workspaceId, userId, role = "member" } = {}) {
    const id = required(workspaceId, "workspaceId");
    const memberId = required(userId, "userId");
    if (!["admin", "member", "viewer", "worker"].includes(role)) throw new ValidationError("invalid role");
    return this._transaction(async (client) => {
      await this._workspace(client, actor, id, true);
      const result = await client.query(`
        INSERT INTO workspace_memberships(workspace_id, user_id, role)
        VALUES ($1, $2, $3)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
        RETURNING *
      `, [id, memberId, role]);
      await this._record(client, actor, id, "workspace.member_added", "membership", `${id}:${memberId}`);
      return membershipRow(result.rows[0]);
    });
  }

  async getWorkspaceRole(subjectId, workspaceId) {
    const result = await this.pool.query(`
      SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2
    `, [required(workspaceId, "workspaceId"), required(subjectId, "subjectId")]);
    return result.rows[0]?.role ?? null;
  }

  async listPrincipalMemberships(subjectId) {
    const result = await this.pool.query(`
      SELECT workspace_id, role
      FROM workspace_memberships
      WHERE user_id = $1
      ORDER BY workspace_id
    `, [required(subjectId, "subjectId")]);
    return result.rows.map((row) => ({ workspaceId: row.workspace_id, role: row.role }));
  }

  async listGenerationCapabilities(actor, workspaceId) {
    await this._workspace(this.pool, actor, required(workspaceId, "workspaceId"));
    return structuredClone(this.generationCapabilities);
  }

  async createProject(actor, { workspaceId, name, description = "", brief = null, idempotencyKey } = {}) {
    const id = required(workspaceId, "workspaceId");
    const safeName = required(name, "name");
    return this._idempotent({
      tenantScope: id, workspaceId: id, operationScope: "project.create", key: idempotencyKey,
      input: { name: safeName, description, brief }, resourceType: "project"
    }, async (client) => {
      await this._workspace(client, actor, id);
      const result = await client.query(`
        INSERT INTO projects(id, workspace_id, name, description, brief)
        VALUES ($1, $2, $3, $4, $5::jsonb)
        RETURNING *
      `, [`project_${this.idFactory()}`, id, safeName, projectDescription(description), JSON.stringify(normalizeBrief(brief))]);
      const project = projectRow(result.rows[0]);
      await this._record(client, actor, id, "project.created", "project", project.id);
      return project;
    });
  }

  async updateProject(actor, { workspaceId, projectId, description, brief, expectedVersion, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const projectIdValue = required(projectId, "projectId");
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw new ValidationError("expectedVersion is required");
    const safeDescription = projectDescription(description);
    const safeBrief = normalizeBrief(brief);
    return this._idempotent({ tenantScope: workspace, workspaceId: workspace, operationScope: `project.update:${projectIdValue}`, key: idempotencyKey,
      input: { description: safeDescription, brief: safeBrief, expectedVersion }, resourceType: "project" }, async (client) => {
      await this._workspace(client, actor, workspace);
      const locked = await client.query("SELECT * FROM projects WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace, projectIdValue]);
      if (locked.rowCount === 0) throw new ResourceNotFoundError();
      if (locked.rows[0].version !== expectedVersion) throw new StaleRevisionError();
      const revision = await client.query(`INSERT INTO revisions(id, workspace_id, project_id, version, manifest)
        VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`, [`revision_${this.idFactory()}`, workspace, projectIdValue, expectedVersion, JSON.stringify({ description: safeDescription, brief: safeBrief })]);
      const updated = await client.query(`UPDATE projects SET description = $3, brief = $4::jsonb, version = version + 1,
        current_revision_id = $5, current_revision_version = $6 WHERE workspace_id = $1 AND id = $2 RETURNING *`, [workspace, projectIdValue, safeDescription, JSON.stringify(safeBrief), revision.rows[0].id, expectedVersion]);
      await this._invalidateRevisionArtifacts(client, actor, workspace, projectIdValue, revision.rows[0].id);
      await this._record(client, actor, workspace, "project.updated", "project", projectIdValue, { revisionId: revision.rows[0].id });
      return projectRow(updated.rows[0]);
    });
  }

  async createGenerationTask(actor, { workspaceId, projectId, operation, revisionId, revisionVersion, fencingToken, provider, storyboardTaskId = null, directionIndex = null, imageAssetId = null, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const project = required(projectId, "projectId");
    const revision = required(revisionId, "revisionId");
    if (!['description_suggestion', 'storyboard_generation', 'candidate_generation'].includes(operation)) throw new ValidationError("operation is invalid");
    if (!Number.isInteger(revisionVersion) || !Number.isInteger(fencingToken)) throw new ValidationError("revision fence is invalid");
    if (!isPlainObject(provider) || typeof provider.provider !== "string" || typeof provider.model !== "string") throw new ValidationError("provider is invalid");
    if (!this.generationCapabilities.some((declaration) => declaration.provider === provider.provider && declaration.capabilities.some((capability) => capability.kind === (operation === "candidate_generation" ? "video" : "llm") && capability.models.includes(provider.model) && capability.operations.includes("submit")))) throw new ConflictError("provider capability is not declared", "UNSUPPORTED_CAPABILITY");
    return this._idempotent({ tenantScope: workspace, workspaceId: workspace, operationScope: `generation.${operation}`, key: idempotencyKey,
      input: { project, revision, revisionVersion, fencingToken, provider, storyboardTaskId, directionIndex, imageAssetId }, resourceType: "task" }, async (client) => {
      await this._workspace(client, actor, workspace);
      const current = await client.query(`SELECT p.version FROM projects p JOIN revisions r ON r.workspace_id = p.workspace_id AND r.project_id = p.id
        WHERE p.workspace_id = $1 AND p.id = $2 AND r.id = $3 AND r.version = $4 FOR UPDATE OF p`, [workspace, project, revision, revisionVersion]);
      if (current.rowCount === 0) throw new ResourceNotFoundError();
      if (current.rows[0].version !== fencingToken) throw new StaleRevisionError();
      let storyboard = null;
      if (operation === 'candidate_generation') {
        storyboard = await client.query("SELECT effect FROM tasks WHERE workspace_id = $1 AND id = $2 AND operation = 'storyboard_generation' AND status = 'succeeded'", [workspace, required(storyboardTaskId, "storyboardTaskId")]);
        if (storyboard.rowCount === 0 || !Number.isInteger(directionIndex) || directionIndex < 0 || directionIndex > 2) throw new ValidationError("candidate input is invalid");
        if (imageAssetId !== null) {
          const image = await client.query(`SELECT 1 FROM assets WHERE workspace_id = $1 AND project_id = $2 AND id = $3
            AND kind = 'image' AND status = 'ready' AND object_key LIKE $4 AND content_type ~ '^image/[a-z0-9.+-]+$'`, [workspace, project, required(imageAssetId, "imageAssetId"), `private/${workspace}/%`]);
          if (image.rowCount !== 1) throw new ValidationError("candidate image asset is invalid");
        }
      }
      const direction = operation === "candidate_generation" ? storyboardDirection(storyboard?.rows[0]?.effect, directionIndex) : null;
      const providerRequest = operation === "candidate_generation"
        ? { provider: provider.provider, model: provider.model, kind: "video", prompt: direction?.summary ?? "", duration_seconds: 5, ...(imageAssetId ? { image_asset_id: imageAssetId } : {}) }
        : { provider: provider.provider, model: provider.model, kind: "text" };
      const result = await client.query(`INSERT INTO tasks(id, workspace_id, project_id, revision_id, type, idempotency_key, timeout_seconds, deadline_at, status, status_reference, input, operation, revision_version, fencing_token)
        VALUES ($1,$2,$3,$4,'generation',$5,900,now() + interval '900 seconds','queued',$6::jsonb,$7::jsonb,$8,$9,$10) RETURNING *`,
      [`task_${this.idFactory()}`, workspace, project, revision, idempotencyKey, JSON.stringify({ state: 'queued', source: 'control-plane', updatedAt: this.clock() }), JSON.stringify({ provider, providerRequest, storyboardTaskId, directionIndex, imageAssetId, direction }), operation, revisionVersion, fencingToken]);
      await this._record(client, actor, workspace, "task.created", "task", result.rows[0].id, { operation });
      return taskRow(result.rows[0]);
    });
  }

  async getProject(actor, projectId) {
    const result = await this.pool.query("SELECT * FROM projects WHERE id = $1", [required(projectId, "projectId")]);
    if (result.rowCount === 0) return null;
    await this._workspace(this.pool, actor, result.rows[0].workspace_id);
    return projectRow(result.rows[0]);
  }

  async listProjects(actor, workspaceId) {
    const id = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, id);
    const result = await this.pool.query(`
      SELECT * FROM projects WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC
    `, [id]);
    return result.rows.map(projectRow);
  }

  async listProjectsPage(actor, workspaceId, options = {}) {
    const id = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, id);
    return this._keysetPage("projects", id, options);
  }

  async createRevision(actor, { workspaceId, projectId, manifest, expectedVersion = null, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const project = required(projectId, "projectId");
    const safeManifest = projectPersistableData(manifest ?? {});
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: `revision.create:${project}`,
      key: idempotencyKey, input: { manifest: safeManifest, expectedVersion }, resourceType: "revision"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const locked = await client.query(`
        SELECT * FROM projects WHERE workspace_id = $1 AND id = $2 FOR UPDATE
      `, [workspace, project]);
      if (locked.rowCount === 0) throw new ResourceNotFoundError();
      const currentVersion = locked.rows[0].version;
      if (expectedVersion !== null && expectedVersion !== currentVersion) throw new StaleRevisionError();
      const result = await client.query(`
        INSERT INTO revisions(id, workspace_id, project_id, version, manifest)
        VALUES ($1, $2, $3, $4, $5::jsonb)
        RETURNING *
      `, [`revision_${this.idFactory()}`, workspace, project, currentVersion, JSON.stringify(safeManifest)]);
      await client.query("UPDATE projects SET version = version + 1, current_revision_id = $3, current_revision_version = $4 WHERE workspace_id = $1 AND id = $2", [workspace, project, result.rows[0].id, currentVersion]);
      const revision = revisionRow(result.rows[0]);
      await this._record(client, actor, workspace, "revision.created", "revision", revision.id, { projectId: project, version: revision.version });
      await this._invalidateRevisionArtifacts(client, actor, workspace, project, revision.id);
      return revision;
    });
  }

  async _invalidateRevisionArtifacts(client, actor, workspaceId, projectId, currentRevisionId) {
    const staleTasks = await client.query(`
      UPDATE tasks t
      SET status = 'expired',
          status_reference = jsonb_build_object(
            'state', 'expired', 'source', 'control-plane',
            'detail', jsonb_build_object('code', 'STALE_REVISION', 'message', 'Render invalidated by a newer revision', 'retryable', false),
            'updatedAt', now()
          ),
          media_asset_id = NULL, preview_asset_id = NULL,
          lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      FROM revisions r
      WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.revision_id = r.id
        AND r.workspace_id = $1 AND r.project_id = $2 AND r.id <> $3
        AND t.type = 'render' AND t.status IN ('queued', 'in_progress', 'succeeded')
      RETURNING t.id, t.revision_id
    `, [workspaceId, projectId, currentRevisionId]);
    for (const row of staleTasks.rows) {
      await this._record(client, actor, workspaceId, "task.expired", "task", row.id, { reason: "stale_revision", revisionId: row.revision_id });
    }

    const staleApprovals = await client.query(`
      UPDATE approvals a
      SET state = 'revoked'
      FROM revisions r
      WHERE a.workspace_id = $1 AND a.revision_id = r.id
        AND r.workspace_id = $1 AND r.project_id = $2 AND r.id <> $3
        AND a.state IN ('approved', 'rejected')
      RETURNING a.id, a.revision_id
    `, [workspaceId, projectId, currentRevisionId]);
    for (const row of staleApprovals.rows) {
      await this._record(client, actor, workspaceId, "approval.revoked", "approval", row.id, { reason: "stale_revision", revisionId: row.revision_id });
    }

    const staleExports = await client.query(`
      UPDATE exports e
      SET state = 'expired', download_url = NULL, download_url_expires_at = NULL, updated_at = now()
      FROM revisions r
      WHERE e.workspace_id = $1 AND e.revision_id = r.id
        AND r.workspace_id = $1 AND r.project_id = $2 AND r.id <> $3
        AND e.state <> 'expired'
      RETURNING e.id, e.revision_id
    `, [workspaceId, projectId, currentRevisionId]);
    for (const row of staleExports.rows) {
      await this._record(client, actor, workspaceId, "export.expired", "export", row.id, { reason: "stale_revision", revisionId: row.revision_id });
    }
  }

  async listRevisions(actor, workspaceId, projectId) {
    const workspace = required(workspaceId, "workspaceId");
    const project = required(projectId, "projectId");
    await this._workspace(this.pool, actor, workspace);
    const exists = await this.pool.query("SELECT 1 FROM projects WHERE workspace_id = $1 AND id = $2", [workspace, project]);
    if (exists.rowCount === 0) throw new ResourceNotFoundError();
    const result = await this.pool.query(`
      SELECT * FROM revisions
      WHERE workspace_id = $1 AND project_id = $2
      ORDER BY version DESC, id DESC
    `, [workspace, project]);
    return result.rows.map(revisionRow);
  }

  async listRevisionsPage(actor, workspaceId, projectId, { limit = DEFAULT_PAGE_LIMIT, cursor = null } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const project = required(projectId, "projectId");
    await this._workspace(this.pool, actor, workspace);
    const safeLimit = pageLimit(limit);
    const position = decodeCursor(cursor, "revisions", `${workspace}:${project}`);
    const values = [workspace, project];
    let predicate = "";
    if (position) {
      values.push(position.version, position.id);
      predicate = "AND (version, id) < ($3, $4)";
    }
    values.push(safeLimit + 1);
    const result = await this.pool.query(`
      SELECT * FROM revisions
      WHERE workspace_id = $1 AND project_id = $2 ${predicate}
      ORDER BY version DESC, id DESC
      LIMIT $${values.length}
    `, values);
    return pageResult(result.rows, safeLimit, revisionRow, (row) => ({ version: row.version, id: row.id }), "revisions", `${workspace}:${project}`);
  }

  async createAsset(actor, { workspaceId, projectId, kind, objectKey = null, uploadIntent = null, metadata = {}, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const project = required(projectId, "projectId");
    const safeMetadata = projectPersistableData(metadata);
    const safeUploadIntent = uploadIntent === null ? null : normalizeUploadIntent(uploadIntent);
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "asset.create", key: idempotencyKey,
      input: { projectId: project, kind, objectKey, uploadIntent: safeUploadIntent, metadata: safeMetadata }, resourceType: "asset"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const exists = await client.query("SELECT 1 FROM projects WHERE workspace_id = $1 AND id = $2", [workspace, project]);
      if (exists.rowCount === 0) throw new ResourceNotFoundError();
      const assetId = `asset_${this.idFactory()}`;
      const assignedObjectKey = safeUploadIntent && this.objectStore
        ? this.objectStore.key({ workspaceId: workspace, assetId })
        : objectKey;
      const status = safeUploadIntent ? "pending_upload" : "ready";
      const result = await client.query(`
        INSERT INTO assets(
          id, workspace_id, project_id, kind, object_key, upload_intent, metadata,
          status, upload_id, content_type, byte_size
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
        RETURNING *
      `, [
        assetId, workspace, project, required(kind, "kind"),
        assignedObjectKey === null ? null : required(assignedObjectKey, "objectKey"),
        JSON.stringify(safeUploadIntent), JSON.stringify(safeMetadata), status,
        safeUploadIntent ? `upload_${assetId}` : null,
        safeUploadIntent?.contentType ?? null,
        safeUploadIntent?.byteSize ?? null
      ]);
      const asset = assetRow(result.rows[0]);
      await this._record(client, actor, workspace, "asset.created", "asset", asset.id);
      return assetForApi(this, asset);
    });
  }

  async listAssets(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM assets WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC
    `, [workspace]);
    return result.rows.map((row) => assetForApi(this, assetRow(row)));
  }

  async getAsset(actor, assetId, workspaceId = null) {
    const result = await this.pool.query("SELECT * FROM assets WHERE id = $1", [required(assetId, "assetId")]);
    if (result.rowCount === 0) return null;
    if (workspaceId !== null && result.rows[0].workspace_id !== required(workspaceId, "workspaceId")) return null;
    await this._workspace(this.pool, actor, result.rows[0].workspace_id);
    return assetForApi(this, assetRow(result.rows[0]));
  }

  async completeAssetUpload(actor, workspaceId, assetId, { etag = null, contentType = null, byteSize = null, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(assetId, "assetId");
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: `asset.complete:${id}`, key: idempotencyKey,
      input: { assetId: id, etag, contentType, byteSize }, resourceType: "asset"
    }, async (client) => {
      const selected = await client.query("SELECT * FROM assets WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace, id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      await this._workspace(client, actor, workspace);
      const current = assetRow(selected.rows[0]);
      if (!["pending_upload", "uploading"].includes(current.status)) {
        if (current.status === "ready") return assetForApi(this, current);
        throw new ConflictError("asset upload is not active", "INVALID_STATE_TRANSITION");
      }
      const verified = this.objectStore && current.objectKey ? await this.objectStore.head(current.objectKey) : null;
      if (verified && current.uploadIntent?.byteSize !== undefined && verified.byteSize !== current.uploadIntent.byteSize) {
        throw new ConflictError("uploaded object size does not match the upload intent", "UPLOAD_VERIFICATION_FAILED");
      }
      if (verified && current.uploadIntent?.contentType && verified.contentType !== current.uploadIntent.contentType) {
        throw new ConflictError("uploaded object type does not match the upload intent", "UPLOAD_VERIFICATION_FAILED");
      }
      const nextContentType = verified?.contentType ?? (contentType === null ? current.contentType : required(contentType, "contentType"));
      const nextByteSize = verified?.byteSize ?? (byteSize === null ? current.byteSize : validateByteSize(byteSize));
      const nextEtag = verified?.etag ?? (etag === null ? null : required(etag, "etag"));
      const result = await client.query(`
        UPDATE assets
        SET status = 'ready', upload_id = NULL, upload_intent = NULL,
            object_key = COALESCE(object_key, $3), content_type = $4,
            byte_size = $5, etag = $6
        WHERE workspace_id = $1 AND id = $2
        RETURNING *
      `, [workspace, id, `synthetic/${workspace}/${id}`, nextContentType, nextByteSize, nextEtag]);
      await this._record(client, actor, workspace, "asset.upload_completed", "asset", id);
      return assetForApi(this, assetRow(result.rows[0]));
    });
  }

  async abortAssetUpload(actor, workspaceId, assetId, { idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(assetId, "assetId");
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: `asset.abort:${id}`, key: idempotencyKey,
      input: { assetId: id }, resourceType: "asset"
    }, async (client) => {
      const selected = await client.query("SELECT * FROM assets WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace, id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      await this._workspace(client, actor, workspace);
      const current = assetRow(selected.rows[0]);
      if (current.status === "aborted") return assetForApi(this, current);
      if (!["pending_upload", "uploading"].includes(current.status)) {
        throw new ConflictError("asset upload is not active", "INVALID_STATE_TRANSITION");
      }
      const result = await client.query(`
        UPDATE assets
        SET status = 'aborted', upload_id = NULL, upload_intent = NULL
        WHERE workspace_id = $1 AND id = $2
        RETURNING *
      `, [workspace, id]);
      await this._record(client, actor, workspace, "asset.upload_aborted", "asset", id);
      return assetForApi(this, assetRow(result.rows[0]));
    });
  }

  async createTemplate(actor, { workspaceId, name, manifest = {} } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    return this._transaction(async (client) => {
      await this._workspace(client, actor, workspace);
      const result = await client.query(`
        INSERT INTO templates(id, workspace_id, name, manifest)
        VALUES ($1, $2, $3, $4::jsonb) RETURNING *
      `, [`template_${this.idFactory()}`, workspace, required(name, "name"), JSON.stringify(projectPersistableData(manifest))]);
      const template = templateRow(result.rows[0]);
      await this._record(client, actor, workspace, "template.created", "template", template.id);
      return template;
    });
  }

  async getTemplate(actor, templateId) {
    const result = await this.pool.query("SELECT * FROM templates WHERE id = $1", [required(templateId, "templateId")]);
    if (result.rowCount === 0) return null;
    await this._workspace(this.pool, actor, result.rows[0].workspace_id);
    return templateRow(result.rows[0]);
  }

  async createTask(actor, {
    workspaceId, projectId = null, revisionId = null, templateId = null, type,
    idempotencyKey, timeoutSeconds = 900, maxRetries = 3, input = {}
  } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const key = required(idempotencyKey, "idempotencyKey");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new ValidationError("timeoutSeconds must be a positive integer");
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new ValidationError("maxRetries must be a non-negative integer");
    const safeInput = projectTaskInput(type, input);
    await this._workspace(this.pool, actor, workspace);
    if (type === "render") {
      const sourceAssetId = safeInput?.source_asset_id ?? safeInput?.asset_id;
      if (typeof sourceAssetId !== "string") throw new ValidationError("render tasks require source_asset_id");
      const source = await this.pool.query(`
        SELECT 1 FROM assets a
        WHERE a.workspace_id = $1 AND a.project_id = $2 AND a.id = $3
          AND a.kind = 'video' AND a.status = 'ready' AND a.content_type = 'video/mp4'
          AND a.byte_size > 0 AND a.object_key LIKE $4
          AND (NOT EXISTS (SELECT 1 FROM candidate_receipts cr WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id)
            OR EXISTS (SELECT 1 FROM candidate_receipts cr JOIN revisions r ON r.id = cr.revision_id
              WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id AND cr.revision_id = $5
                AND r.manifest #>> '{projection,selectedCandidateId}' = a.id))
      `, [workspace, projectId, sourceAssetId, `private/${workspace}/%`, revisionId]);
      if (source.rowCount === 0) throw new ConflictError("render source asset is not ready", "INVALID_REQUEST");
      if (safeInput.profile !== "vertical") throw new ValidationError("render profile must be vertical");
    }
    if (type === "render" && revisionId !== null) {
      const current = await this.pool.query(`
        SELECT p.version = r.version + 1 AS current
        FROM revisions r JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
        WHERE r.workspace_id = $1 AND r.id = $2
      `, [workspace, required(revisionId, "revisionId")]);
      if (current.rowCount === 0) throw new ResourceNotFoundError();
      if (!current.rows[0].current) throw new StaleRevisionError();
    }
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "task.create", key,
      input: { projectId, revisionId, templateId, type, timeoutSeconds, maxRetries, input: safeInput }, resourceType: "task"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      if (projectId !== null) projectId = required(projectId, "projectId");
      if (revisionId !== null) revisionId = required(revisionId, "revisionId");
      if (templateId !== null) templateId = required(templateId, "templateId");
      if (revisionId !== null) {
        const revision = await client.query(`
          SELECT r.project_id, r.version, p.version AS project_version
          FROM revisions r JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
          WHERE r.workspace_id = $1 AND r.id = $2
          FOR UPDATE OF p
        `, [workspace, revisionId]);
        if (revision.rowCount === 0 || (projectId && projectId !== revision.rows[0].project_id)) throw new ResourceNotFoundError();
        if (type === "render" && Number(revision.rows[0].project_version) !== Number(revision.rows[0].version) + 1) throw new StaleRevisionError();
        projectId ??= revision.rows[0].project_id;
        if (type === "render") {
          const sourceAssetId = safeInput?.source_asset_id ?? safeInput?.asset_id;
          const source = await client.query(`
            SELECT 1 FROM assets a
            WHERE a.workspace_id = $1 AND a.project_id = $2 AND a.id = $3
              AND a.kind = 'video' AND a.status = 'ready' AND a.content_type = 'video/mp4'
              AND a.byte_size > 0 AND a.object_key LIKE $4
              AND (NOT EXISTS (SELECT 1 FROM candidate_receipts cr WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id)
                OR EXISTS (SELECT 1 FROM candidate_receipts cr JOIN revisions r ON r.id = cr.revision_id
                  WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id AND cr.revision_id = $5
                    AND r.manifest #>> '{projection,selectedCandidateId}' = a.id))
          `, [workspace, projectId, sourceAssetId, `private/${workspace}/%`, revisionId]);
          if (source.rowCount !== 1) throw new ConflictError("render source asset is not verified", "INVALID_REQUEST");
        }
      } else if (projectId !== null) {
        const project = await client.query("SELECT 1 FROM projects WHERE workspace_id = $1 AND id = $2", [workspace, projectId]);
        if (project.rowCount === 0) throw new ResourceNotFoundError();
      }
      if (templateId !== null) {
        const template = await client.query("SELECT 1 FROM templates WHERE workspace_id = $1 AND id = $2", [workspace, templateId]);
        if (template.rowCount === 0) throw new ResourceNotFoundError();
      }
      const statusReference = { state: "queued", source: "control-plane", updatedAt: new Date().toISOString() };
      const result = await client.query(`
        INSERT INTO tasks(
          id, workspace_id, project_id, revision_id, template_id, type,
          idempotency_key, timeout_seconds, max_retries, status,
          status_reference, input, deadline_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued',
          $10::jsonb, $11::jsonb, now() + make_interval(secs => $8::integer)
        ) RETURNING *
      `, [
        `task_${this.idFactory()}`, workspace, projectId, revisionId, templateId,
        required(type, "type"), key, timeoutSeconds, maxRetries,
        JSON.stringify(statusReference), JSON.stringify(safeInput)
      ]);
      const task = taskRow(result.rows[0]);
      await this._record(client, actor, workspace, "task.created", "task", task.id);
      return task;
    });
  }

  async getTask(actor, taskId) {
    const result = await this.pool.query("SELECT * FROM tasks WHERE id = $1", [required(taskId, "taskId")]);
    if (result.rowCount === 0) return null;
    await this._workspace(this.pool, actor, result.rows[0].workspace_id);
    return taskRow(result.rows[0]);
  }

  async getTaskInWorkspace(actor, workspaceId, taskId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(
      "SELECT * FROM tasks WHERE workspace_id = $1 AND id = $2",
      [workspace, required(taskId, "taskId")]
    );
    return result.rowCount === 0 ? null : taskRow(result.rows[0]);
  }

  async setTaskProjection(actor, taskId, { progress = null, stages = [], mediaAssetId = null, previewAssetId = null } = {}) {
    const id = required(taskId, "taskId");
    const safeProgress = progress === null ? null : taskProgress(progress);
    const safeStages = taskStages(stages);
    return this._transaction(async (client) => {
      const selected = await client.query("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      const workspace = selected.rows[0].workspace_id;
      await this._workspace(client, actor, workspace, true);
      if (selected.rows[0].type === "render" && selected.rows[0].revision_id !== null) {
        const current = await client.query(`
          SELECT 1 FROM revisions r JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
          WHERE r.workspace_id = $1 AND r.id = $2 AND p.version = r.version + 1
        `, [workspace, selected.rows[0].revision_id]);
        if (current.rowCount === 0) throw new StaleRevisionError();
      }
      for (const assetId of [mediaAssetId, previewAssetId]) {
        if (assetId === null) continue;
        const asset = await client.query(
          "SELECT 1 FROM assets WHERE workspace_id = $1 AND id = $2",
          [workspace, required(assetId, "assetId")]
        );
        if (asset.rowCount === 0) throw new ResourceNotFoundError();
      }
      const result = await client.query(`
        UPDATE tasks
        SET progress = $2::jsonb, stages = $3::jsonb,
            media_asset_id = $4, preview_asset_id = $5, updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [id, JSON.stringify(safeProgress), JSON.stringify(safeStages), mediaAssetId, previewAssetId]);
      return taskRow(result.rows[0]);
    });
  }

  async retryTask(actor, workspaceId, taskId, { idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(taskId, "taskId");
    const key = required(idempotencyKey, "idempotencyKey");
    await this._workspace(this.pool, actor, workspace);
    const existingTask = await this.pool.query(`
      SELECT t.type, t.revision_id, r.version AS revision_version, p.version AS project_version
      FROM tasks t
      LEFT JOIN revisions r ON r.workspace_id = t.workspace_id AND r.id = t.revision_id
      LEFT JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
      WHERE t.workspace_id = $1 AND t.id = $2
    `, [workspace, id]);
    if (existingTask.rowCount === 0) throw new ResourceNotFoundError();
    if (existingTask.rows[0].type === "render" && existingTask.rows[0].revision_id !== null &&
        Number(existingTask.rows[0].project_version) !== Number(existingTask.rows[0].revision_version) + 1) {
      throw new StaleRevisionError();
    }
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: `task.retry:${id}`, key,
      input: { taskId: id }, resourceType: "task"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const snapshot = await client.query(
        "SELECT type, revision_id FROM tasks WHERE workspace_id = $1 AND id = $2",
        [workspace, id]
      );
      if (snapshot.rowCount === 0) throw new ResourceNotFoundError();
      if (snapshot.rows[0].type === "render" && snapshot.rows[0].revision_id !== null) {
        const current = await client.query(`
          SELECT 1 FROM revisions r JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
          WHERE r.workspace_id = $1 AND r.id = $2 AND p.version = r.version + 1
          FOR UPDATE OF p
        `, [workspace, snapshot.rows[0].revision_id]);
        if (current.rowCount === 0) throw new StaleRevisionError();
      }
      const selected = await client.query(
        "SELECT * FROM tasks WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
        [workspace, id]
      );
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      const original = selected.rows[0];
      if (!["failed", "expired"].includes(original.status) || original.retry_count >= original.max_retries) {
        throw new ConflictError("task is not retryable", "INVALID_STATE_TRANSITION");
      }
      const retryCount = original.retry_count + 1;
      await client.query(
        "UPDATE tasks SET retry_count = $2, updated_at = now() WHERE id = $1",
        [id, retryCount]
      );
      const statusReference = { state: "queued", source: "control-plane", updatedAt: this.clock() };
      const retryId = `task_${this.idFactory()}`;
      const result = await client.query(`
        INSERT INTO tasks(
          id, workspace_id, project_id, revision_id, parent_task_id, template_id,
          type, idempotency_key, timeout_seconds, max_retries, retry_count,
          attempt, status, status_reference, input, deadline_at, progress, stages,
          media_asset_id, preview_asset_id
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, 'queued', $13::jsonb, $14::jsonb,
          now() + make_interval(secs => $9::integer), NULL, $15::jsonb, $16, $17
        ) RETURNING *
      `, [
        retryId, workspace, original.project_id, original.revision_id, id, original.template_id,
        original.type, key, original.timeout_seconds, original.max_retries, retryCount,
        original.attempt + 1, JSON.stringify(statusReference), JSON.stringify(original.input),
        JSON.stringify(original.stages ?? []), original.media_asset_id, original.preview_asset_id
      ]);
      await this._record(client, actor, workspace, "task.retried", "task", retryId, {
        parentTaskId: id,
        attempt: original.attempt + 1
      });
      return taskRow(result.rows[0]);
    });
  }

  async listTasks(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    await this.sweepExpiredTasks({ workspaceId: workspace });
    const result = await this.pool.query(`
      SELECT * FROM tasks WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC
    `, [workspace]);
    return result.rows.map(taskRow);
  }

  async listTasksPage(actor, workspaceId, options = {}) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    await this.sweepExpiredTasks({ workspaceId: workspace });
    return this._keysetPage("tasks", workspace, options);
  }

  async _keysetPage(collection, workspaceId, { limit = DEFAULT_PAGE_LIMIT, cursor = null } = {}) {
    const definitions = {
      projects: { mapper: projectRow },
      tasks: { mapper: taskRow }
    };
    const definition = definitions[collection];
    if (!definition) throw new TypeError("Unsupported page collection");
    const safeLimit = pageLimit(limit);
    const position = decodeCursor(cursor, collection, workspaceId);
    const values = [workspaceId];
    let predicate = "";
    if (position) {
      values.push(position.createdAt, position.id);
      predicate = "AND (created_at, id) < ($2::timestamptz, $3)";
    }
    values.push(safeLimit + 1);
    const result = await this.pool.query(`
      SELECT * FROM ${collection}
      WHERE workspace_id = $1 ${predicate}
      ORDER BY created_at DESC, id DESC
      LIMIT $${values.length}
    `, values);
    return pageResult(
      result.rows,
      safeLimit,
      definition.mapper,
      (row) => ({ createdAt: iso(row.created_at), id: row.id }),
      collection,
      workspaceId
    );
  }

  async updateTaskStatus(actor, taskId, nextState, { source = "control-plane", detail = null } = {}) {
    const id = required(taskId, "taskId");
    if (!TASK_STATES.includes(nextState)) throw new ValidationError("invalid task state");
    required(source, "source");
    projectTaskDetail(detail);
    return this._transaction(async (client) => {
      const selected = await client.query("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [id]);
      if (selected.rowCount === 0) return null;
      const current = selected.rows[0];
      await this._workspace(client, actor, current.workspace_id, true);
      if (current.status !== nextState) {
        throw new ConflictError("PostgreSQL task transitions require cancelTask or a fenced lease", "INVALID_STATE_TRANSITION");
      }
      return taskRow(current);
    });
  }

  async cancelTask(actor, workspaceId, taskId) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(taskId, "taskId");
    return this._transaction(async (client) => {
      await this._workspace(client, actor, workspace, true);
      const selected = await client.query(`
        SELECT * FROM tasks WHERE workspace_id = $1 AND id = $2 FOR UPDATE
      `, [workspace, id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      if (TERMINAL_STATES.has(selected.rows[0].status)) throw new TaskNotCancellableError();
      const statusReference = { state: "cancelled", source: "control-plane", detail: null, updatedAt: new Date().toISOString() };
      const result = await client.query(`
        UPDATE tasks
        SET status = 'cancelled', status_reference = $3::jsonb, updated_at = now(),
            lease_owner = NULL, lease_expires_at = NULL
        WHERE workspace_id = $1 AND id = $2 AND status IN ('queued', 'in_progress')
        RETURNING *
      `, [workspace, id, JSON.stringify(statusReference)]);
      if (result.rowCount === 0) throw new TaskNotCancellableError();
      await this._record(client, actor, workspace, "task.cancelled", "task", id, { source: "control-plane" });
      return taskRow(result.rows[0]);
    });
  }

  async taskReference(actor, taskId) {
    const task = await this.getTask(actor, taskId);
    return task ? { taskId: task.id, workspaceId: task.workspaceId, state: task.status, updatedAt: task.updatedAt } : null;
  }

  async claimTask({ workerId, leaseSeconds = 60, workspaceId = null, taskType = null, workerScope = false } = {}) {
    const worker = required(workerId, "workerId");
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
      throw new ValidationError("leaseSeconds must be between 1 and 3600");
    }
    if (taskType !== null && !["generation", "render", "export"].includes(taskType)) {
      throw new ValidationError("taskType is invalid");
    }
    return this._transaction(async (client) => {
      await this._sweepExpiredTasks(client, workspaceId);
      const values = [];
      let workspacePredicate = "";
      let taskTypePredicate = "";
      let workerPredicate = "";
      if (workspaceId !== null) {
        values.push(required(workspaceId, "workspaceId"));
        workspacePredicate = `AND workspace_id = $${values.length}`;
      }
      if (taskType !== null) {
        values.push(taskType);
        taskTypePredicate = `AND type = $${values.length}`;
      }
      if (workerScope === true) {
        values.push(worker);
        workerPredicate = `AND EXISTS (
          SELECT 1 FROM workspace_memberships membership
          WHERE membership.workspace_id = tasks.workspace_id
            AND membership.user_id = $${values.length}
            AND membership.role = 'worker'
        )`;
      } else if (workerScope !== false) {
        throw new ValidationError("workerScope is invalid");
      }
      values.push(leaseSeconds);
      const result = await client.query(`
        WITH candidate AS (
          SELECT id
          FROM tasks
          WHERE status IN ('queued', 'in_progress')
            AND deadline_at > now()
            AND (status = 'queued' OR lease_expires_at IS NULL OR lease_expires_at <= now())
            ${workspacePredicate}
            ${taskTypePredicate}
            ${workerPredicate}
          ORDER BY created_at, id
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE tasks t
        SET status = 'in_progress',
            status_reference = jsonb_build_object(
              'state', 'in_progress', 'source', 'worker', 'updatedAt', now()
            ),
            lease_owner = $${values.length + 1},
            lease_token = lease_token + 1,
            lease_expires_at = LEAST(deadline_at, now() + make_interval(secs => $${values.length})),
            updated_at = now()
        FROM candidate
        WHERE t.id = candidate.id
        RETURNING t.*
      `, [...values, worker]);
      if (result.rowCount === 0) return null;
      const task = taskRow(result.rows[0]);
      if (task.operation === "candidate_generation" && task.input?.imageAssetId) {
        const image = await client.query(`SELECT id, object_key FROM assets WHERE workspace_id = $1 AND id = $2
          AND kind = 'image' AND status = 'ready' AND object_key LIKE $3`, [task.workspaceId, task.input.imageAssetId, `private/${task.workspaceId}/%`]);
        if (image.rowCount !== 1) throw new ConflictError("candidate image asset is invalid", "INVALID_REQUEST");
        task.input.providerRequest = { ...task.input.providerRequest, image: this.signObjectUrl({ assetId: image.rows[0].id, objectKey: image.rows[0].object_key, purpose: "generation-input" }) };
        delete task.input.providerRequest.image_asset_id;
      }
      if (task.type === "render" && task.revisionId) {
        const descriptor = await client.query(`
          SELECT r.manifest, a.id AS source_asset_id, a.object_key AS source_object_key,
                 a.content_type AS source_content_type, a.byte_size AS source_byte_size
          FROM revisions r
          LEFT JOIN assets a ON a.workspace_id = r.workspace_id
            AND a.id = COALESCE(($2::jsonb->>'source_asset_id'), ($2::jsonb->>'asset_id'))
            AND a.kind = 'video' AND a.status = 'ready' AND a.content_type = 'video/mp4'
            AND a.byte_size > 0 AND a.object_key LIKE ('private/' || r.workspace_id || '/%')
            AND (NOT EXISTS (SELECT 1 FROM candidate_receipts cr WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id)
              OR EXISTS (SELECT 1 FROM candidate_receipts cr WHERE cr.workspace_id = a.workspace_id AND cr.asset_id = a.id AND cr.revision_id = r.id
                AND r.manifest #>> '{projection,selectedCandidateId}' = a.id))
          WHERE r.workspace_id = $1 AND r.id = $3
        `, [task.workspaceId, JSON.stringify(task.input ?? {}), task.revisionId]);
        if (descriptor.rowCount === 1 && descriptor.rows[0].source_asset_id !== null) {
          task.renderDescriptor = {
            revisionId: task.revisionId,
            manifest: descriptor.rows[0].manifest,
            sourceAssetId: descriptor.rows[0].source_asset_id,
            sourceObjectKey: descriptor.rows[0].source_object_key,
            sourceUrl: descriptor.rows[0].source_object_key && this.objectStore ? this.objectStore.signUrl({ key: descriptor.rows[0].source_object_key, method: "GET", expiresInSeconds: 300, publicUrl: false }) : null,
            sourceContentType: descriptor.rows[0].source_content_type,
            sourceByteSize: descriptor.rows[0].source_byte_size === null ? null : Number(descriptor.rows[0].source_byte_size)
          };
          if (this.objectStore) {
            task.renderDescriptor.outputObjectKey = this.objectStore.key({ workspaceId: task.workspaceId, assetId: task.id, purpose: "render" });
            task.renderDescriptor.outputUploadUrl = this.objectStore.signUrl({ key: task.renderDescriptor.outputObjectKey, method: "PUT", contentType: "video/mp4", expiresInSeconds: 900, publicUrl: false });
          }
        } else {
          throw new ConflictError("render source asset is not verified", "INVALID_REQUEST");
        }
      }
      await this._record(client, { userId: worker }, task.workspaceId, "task.leased", "task", task.id, {
        leaseToken: String(result.rows[0].lease_token)
      });
      return { ...task, leaseOwner: worker, leaseToken: String(result.rows[0].lease_token), leaseExpiresAt: iso(result.rows[0].lease_expires_at) };
    });
  }

  async renewTaskLease({ workspaceId, taskId, workerId, leaseToken, leaseSeconds = 60 } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(taskId, "taskId");
    const worker = required(workerId, "workerId");
    const token = bigintToken(leaseToken);
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
      throw new ValidationError("leaseSeconds must be between 1 and 3600");
    }
    const result = await this.pool.query(`
      UPDATE tasks
      SET lease_expires_at = LEAST(deadline_at, now() + make_interval(secs => $5)), updated_at = now()
      WHERE workspace_id = $1 AND id = $2 AND status = 'in_progress'
        AND lease_owner = $3 AND lease_token = $4::bigint
        AND lease_expires_at > now() AND deadline_at > now()
      RETURNING lease_expires_at
    `, [workspace, id, worker, token, leaseSeconds]);
    if (result.rowCount === 0) throw new ConflictError("task lease is stale", "INVALID_STATE_TRANSITION");
    return { leaseExpiresAt: iso(result.rows[0].lease_expires_at), leaseToken: token };
  }

  async completeTaskLease({ workspaceId, taskId, workerId, leaseToken, state, result = null, error = null } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(taskId, "taskId");
    const worker = required(workerId, "workerId");
    const token = bigintToken(leaseToken);
    if (!TERMINAL_STATES.has(state)) throw new ValidationError("lease completion requires a terminal state");
    const safeResult = result === null ? null : projectPersistableData(result);
    const safeError = error === null ? null : sanitizeErrorContract(error);
    const completed = await this._transaction(async (client) => {
      const currentTask = await client.query("SELECT * FROM tasks WHERE workspace_id = $1 AND id = $2 AND status = 'in_progress' AND lease_owner = $3 AND lease_token = $4::bigint FOR UPDATE", [workspace, id, worker, token]);
      if (currentTask.rowCount === 0) {
        await this._sweepExpiredTasks(client, workspace);
        return null;
      }
      const statusReference = {
        state,
        source: "worker",
        detail: safeError,
        updatedAt: new Date().toISOString()
      };
      let effect = null;
      let candidateReceipt = null;
      if (state === "succeeded" && currentTask.rows[0].operation !== null) {
        const task = taskRow(currentTask.rows[0]);
        effect = generationSuccessEffect(task, safeResult);
        const project = await client.query("SELECT * FROM projects WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace, task.projectId]);
        if (project.rowCount === 0 || project.rows[0].version !== task.fencingToken || project.rows[0].current_revision_id !== task.revisionId || project.rows[0].current_revision_version !== task.revisionVersion) throw new StaleRevisionError();
        const revisionId = `revision_${this.idFactory()}`;
        if (effect.kind === "candidate_asset") {
          const assetId = `asset_${this.idFactory()}`;
          const receiptId = `candidate_receipt_${this.idFactory()}`;
          const candidateReceiptFacts = privateCandidateReceipt(safeResult.receipt, workspace);
          if (this.objectStore) {
            const head = await this.objectStore.head(candidateReceiptFacts.objectKey);
            if (head.contentType !== candidateReceiptFacts.contentType || head.byteSize !== candidateReceiptFacts.byteSize) {
              throw new ValidationError("candidate receipt object facts are invalid");
            }
            candidateReceiptFacts.etag = head.etag;
          }
          await client.query(`INSERT INTO assets(id, workspace_id, project_id, kind, object_key, metadata, status, content_type, byte_size, etag)
            VALUES ($1,$2,$3,'video',$4,$5::jsonb,'ready',$6,$7,$8)`, [assetId, workspace, task.projectId,
            candidateReceiptFacts.objectKey, JSON.stringify({ candidate: effect._candidate, media: candidateReceiptFacts.media }),
            candidateReceiptFacts.contentType, candidateReceiptFacts.byteSize, candidateReceiptFacts.etag]);
          candidateReceipt = { receiptId, assetId, receipt: effect._receipt };
          effect = { kind: "candidate_asset", candidate_asset_id: assetId, receipt_id: receiptId, revision_id: revisionId, revision_version: project.rows[0].version, fencing_token: project.rows[0].version + 1, storyboard_task_id: task.input.storyboardTaskId, direction_index: task.input.directionIndex };
        }
        const manifest = generationRevisionManifest(task, effect);
        await client.query("INSERT INTO revisions(id, workspace_id, project_id, version, manifest) VALUES ($1,$2,$3,$4,$5::jsonb)", [revisionId, workspace, task.projectId, project.rows[0].version, JSON.stringify(manifest)]);
        if (candidateReceipt) await client.query("INSERT INTO candidate_receipts(id, workspace_id, task_id, revision_id, asset_id, storyboard_task_id, direction_index, receipt) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)", [candidateReceipt.receiptId, workspace, task.id, revisionId, candidateReceipt.assetId, task.input.storyboardTaskId, task.input.directionIndex, JSON.stringify(candidateReceipt.receipt)]);
        await client.query("UPDATE projects SET version = version + 1, current_revision_id = $3, current_revision_version = $4 WHERE workspace_id = $1 AND id = $2", [workspace, task.projectId, revisionId, project.rows[0].version]);
        await this._invalidateRevisionArtifacts(client, { userId: worker }, workspace, task.projectId, revisionId);
      }
      let previewAssetId = state === "succeeded" && currentTask.rows[0].type === "render" && isPlainObject(safeResult)
        ? (safeResult.preview_asset_id ?? safeResult.output_asset_id ?? null) : null;
      let renderReceiptId = null;
      let outputProvenance = null;
      if (state === "succeeded" && currentTask.rows[0].type === "render" && isPlainObject(safeResult) && safeResult.output_object_key && this.objectStore) {
        const expectedObjectKey = this.objectStore.key({ workspaceId: workspace, assetId: id, purpose: "render" });
        if (safeResult.output_object_key !== expectedObjectKey) throw new ValidationError("render output object key does not match the lease");
        const receipt = safeResult.render_receipt ?? safeResult.receipt;
        if (!isPlainObject(receipt) || receipt.validation?.probePassed !== true || receipt.validation?.fullDecodePassed !== true) {
          throw new ValidationError("render receipt must prove probe and full decode validation");
        }
        const head = await this.objectStore.head(safeResult.output_object_key);
        if (head.contentType !== "video/mp4" || !Number.isInteger(head.byteSize) || head.byteSize < 1 || typeof head.etag !== "string" || head.etag.length === 0) {
          throw new ValidationError("render output object facts are invalid");
        }
        const taskInfo = await client.query("SELECT project_id FROM tasks WHERE workspace_id = $1 AND id = $2", [workspace, id]);
        const assetId = `asset_${this.idFactory()}`;
        await client.query(`INSERT INTO assets(id, workspace_id, project_id, kind, object_key, metadata, status, content_type, byte_size, etag) VALUES ($1,$2,$3,'video',$4,$5::jsonb,'ready',$6,$7,$8)`, [assetId, workspace, taskInfo.rows[0].project_id, safeResult.output_object_key, JSON.stringify({ media: safeResult.media ?? {} }), head.contentType, head.byteSize, head.etag]);
        previewAssetId = assetId;
        outputProvenance = {
          objectKey: safeResult.output_object_key,
          etag: head.etag,
          byteSize: head.byteSize,
          contentType: head.contentType,
          media: safeResult.media ?? {}
        };
      }
      if (previewAssetId !== null) {
        const asset = await client.query("SELECT 1 FROM assets WHERE workspace_id = $1 AND id = $2 AND status = 'ready'", [workspace, previewAssetId]);
        if (asset.rowCount === 0) throw new ResourceNotFoundError();
        if (currentTask.rows[0].type === "render" && state === "succeeded") {
          const taskFacts = await client.query("SELECT revision_id FROM tasks WHERE workspace_id = $1 AND id = $2", [workspace, id]);
          const receipt = isPlainObject(safeResult) ? safeResult.render_receipt ?? safeResult.receipt ?? null : null;
          if (receipt !== null) {
            renderReceiptId = `receipt_${this.idFactory()}`;
            await client.query(`
              INSERT INTO render_receipts(id, workspace_id, revision_id, task_id, output_asset_id, provenance, receipt)
              VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
            `, [renderReceiptId, workspace, taskFacts.rows[0].revision_id, id, previewAssetId, JSON.stringify(outputProvenance ?? {}), JSON.stringify(receipt)]);
          }
        }
      }
      const updated = await client.query(`
        UPDATE tasks
        SET status = $6, status_reference = $7::jsonb,
            result = $8::jsonb, error = $9::jsonb, updated_at = now(),
            preview_asset_id = COALESCE($10, preview_asset_id),
            output_asset_id = COALESCE($10, output_asset_id),
            render_receipt = CASE WHEN $10 IS NOT NULL THEN $11::jsonb ELSE render_receipt END,
            output_provenance = CASE WHEN $10 IS NOT NULL THEN $12::jsonb ELSE output_provenance END,
            effect = $13::jsonb,
            lease_owner = NULL, lease_expires_at = NULL
        WHERE workspace_id = $1 AND id = $2 AND status = 'in_progress'
          AND lease_owner = $3 AND lease_token = $4::bigint
          AND lease_expires_at > now() AND deadline_at > now()
          AND $5::boolean
        RETURNING *
      `, [
        workspace, id, worker, token, true, state, JSON.stringify(statusReference),
        JSON.stringify(safeResult), JSON.stringify(safeError), previewAssetId,
        JSON.stringify(isPlainObject(safeResult) ? safeResult.render_receipt ?? safeResult.receipt ?? null : null),
        JSON.stringify(outputProvenance), JSON.stringify(effect)
      ]);
      if (updated.rowCount === 0) {
        await this._sweepExpiredTasks(client, workspace);
        return null;
      }
      await this._record(client, { userId: worker }, workspace, `task.${state}`, "task", id, { leaseToken: token });
      return taskRow(updated.rows[0]);
    });
    if (completed === null) {
      throw new ConflictError("task lease is stale or the task deadline elapsed", "INVALID_STATE_TRANSITION");
    }
    return completed;
  }

  async sweepExpiredTasks({ workspaceId = null } = {}) {
    return this._transaction((client) => this._sweepExpiredTasks(client, workspaceId));
  }

  async _sweepExpiredTasks(client, workspaceId) {
    const values = [];
    let predicate = "";
    if (workspaceId !== null) {
      values.push(required(workspaceId, "workspaceId"));
      predicate = `AND workspace_id = $${values.length}`;
    }
    const statusReference = JSON.stringify({ state: "expired", source: "control-plane", detail: null, updatedAt: new Date().toISOString() });
    values.push(statusReference);
    const result = await client.query(`
      UPDATE tasks
      SET status = 'expired', status_reference = $${values.length}::jsonb,
          updated_at = now(), lease_owner = NULL, lease_expires_at = NULL
      WHERE status IN ('queued', 'in_progress') AND deadline_at <= now() ${predicate}
      RETURNING id, workspace_id
    `, values);
    for (const row of result.rows) {
      await this._record(client, { userId: "control-plane" }, row.workspace_id, "task.expired", "task", row.id);
    }
    return result.rowCount;
  }

  async recordApproval(actor, { workspaceId, revisionId, renderTaskId, decision = "approved", idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const revision = required(revisionId, "revisionId");
    const renderTask = required(renderTaskId, "renderTaskId");
    if (!["approved", "rejected"].includes(decision)) throw new ValidationError("decision is invalid");
    const { principal } = await this._workspace(this.pool, actor, workspace, true);
    const current = await this.pool.query(`
      SELECT 1 FROM revisions r JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
      JOIN tasks t ON t.workspace_id = r.workspace_id AND t.revision_id = r.id
      WHERE r.workspace_id = $1 AND r.id = $2 AND t.id = $3
        AND p.version = r.version + 1 AND t.type = 'render' AND t.status = 'succeeded'
    `, [workspace, revision, renderTask]);
    if (current.rowCount === 0) throw new StaleRevisionError();
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "approval.create", key: idempotencyKey,
      input: { revisionId: revision, renderTaskId: renderTask, decision }, resourceType: "approval"
    }, async (client) => {
      await this._workspace(client, actor, workspace, true);
      const valid = await client.query(`
        SELECT 1 FROM revisions r
        JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
        JOIN tasks t ON t.workspace_id = r.workspace_id AND t.revision_id = r.id
        JOIN workspace_memberships m ON m.workspace_id = r.workspace_id AND m.user_id = $4
        WHERE r.workspace_id = $1 AND r.id = $2 AND t.id = $3
          AND p.version = r.version + 1
          AND m.role IN ('owner', 'admin') AND t.type = 'render' AND t.status = 'succeeded'
        FOR UPDATE OF p, r, t, m
      `, [workspace, revision, renderTask, principal.userId]);
      if (valid.rowCount === 0) throw new StaleRevisionError();
      const existing = await client.query(`
        SELECT 1 FROM approvals
        WHERE workspace_id = $1 AND revision_id = $2 AND render_task_id = $3
          AND state IN ('approved', 'rejected')
      `, [workspace, revision, renderTask]);
      if (existing.rowCount !== 0) throw new ConflictError("An approval decision already exists for this render", "INVALID_STATE_TRANSITION");
      const result = await client.query(`
        INSERT INTO approvals(id, workspace_id, revision_id, render_task_id, state, decided_by_subject_id)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
      `, [`approval_${this.idFactory()}`, workspace, revision, renderTask, decision, principal.userId]);
      const approval = approvalRow(result.rows[0]);
      await this._record(client, actor, workspace, `approval.${decision}`, "approval", approval.id, { revisionId: revision, renderTaskId: renderTask, decidedBySubjectId: principal.userId });
      return approval;
    });
  }

  async listApprovals(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM approvals WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC
    `, [workspace]);
    return result.rows.map(approvalRow);
  }

  async getApproval(actor, workspaceId, approvalId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(
      "SELECT * FROM approvals WHERE workspace_id = $1 AND id = $2",
      [workspace, required(approvalId, "approvalId")]
    );
    if (result.rowCount === 0) throw new ResourceNotFoundError();
    return approvalRow(result.rows[0]);
  }

  async createExport(actor, { workspaceId, revisionId, renderTaskId, approvalId, profile = "default", idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const revision = required(revisionId, "revisionId");
    const renderTask = required(renderTaskId, "renderTaskId");
    const approval = required(approvalId, "approvalId");
    const safeProfile = required(profile, "profile");
    await this._workspace(this.pool, actor, workspace);
    const refs = await this.pool.query(`
      SELECT 1 FROM revisions r
      JOIN tasks t ON t.workspace_id = r.workspace_id AND t.id = $3
      JOIN approvals a ON a.workspace_id = r.workspace_id AND a.id = $4
      WHERE r.workspace_id = $1 AND r.id = $2 AND t.workspace_id = $1 AND a.workspace_id = $1
    `, [workspace, revision, renderTask, approval]);
    if (refs.rowCount === 0) throw new ResourceNotFoundError();
    const gate = await this.pool.query(`
      SELECT 1 FROM approvals a
      JOIN revisions r ON r.workspace_id = a.workspace_id AND r.id = a.revision_id
      JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
      JOIN tasks t ON t.workspace_id = a.workspace_id AND t.id = a.render_task_id
      JOIN workspace_memberships m ON m.workspace_id = a.workspace_id AND m.user_id = a.decided_by_subject_id
      WHERE a.workspace_id = $1 AND a.id = $2 AND a.revision_id = $3 AND a.render_task_id = $4
        AND a.state = 'approved' AND m.role IN ('owner', 'admin') AND p.version = r.version + 1
        AND t.revision_id = $3 AND t.type = 'render' AND t.status = 'succeeded'
    `, [workspace, approval, revision, renderTask]);
    if (gate.rowCount === 0) throw new ApprovalRequiredError();
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "export.create", key: idempotencyKey,
      input: { revisionId: revision, renderTaskId: renderTask, approvalId: approval, profile: safeProfile }, resourceType: "export"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const valid = await client.query(`
        SELECT 1
        FROM approvals a
        JOIN revisions r ON r.workspace_id = a.workspace_id AND r.id = a.revision_id
        JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
        JOIN tasks t ON t.workspace_id = a.workspace_id AND t.id = a.render_task_id
        JOIN workspace_memberships m ON m.workspace_id = a.workspace_id AND m.user_id = a.decided_by_subject_id
        WHERE a.workspace_id = $1 AND a.id = $2 AND a.revision_id = $3
          AND a.render_task_id = $4 AND a.state = 'approved'
          AND m.role IN ('owner', 'admin') AND p.version = r.version + 1
          AND t.revision_id = $3 AND t.type = 'render' AND t.status = 'succeeded'
        FOR UPDATE OF p, r, a, t, m
      `, [workspace, approval, revision, renderTask]);
      if (valid.rowCount === 0) throw new ApprovalRequiredError();
      const preview = this.objectStore ? await client.query(`
        SELECT a.object_key, rr.id AS render_receipt_id
        FROM tasks t JOIN assets a ON a.workspace_id = t.workspace_id AND a.id = t.preview_asset_id
        LEFT JOIN render_receipts rr ON rr.workspace_id = t.workspace_id AND rr.task_id = t.id
        WHERE t.workspace_id = $1 AND t.id = $2 AND a.status = 'ready'
      `, [workspace, renderTask]) : { rowCount: 0, rows: [] };
      const outputKey = preview.rows[0]?.object_key ?? null;
      const renderReceiptId = preview.rows[0]?.render_receipt_id ?? null;
      const outputUrl = outputKey ? this.objectStore.downloadUrl(outputKey) : null;
      const outputExpiry = outputUrl ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      const result = await client.query(`
        INSERT INTO exports(id, workspace_id, revision_id, render_task_id, approval_id, profile, state, download_url, download_url_expires_at, render_receipt_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *
      `, [`export_${this.idFactory()}`, workspace, revision, renderTask, approval, safeProfile, outputUrl ? "succeeded" : "queued", outputUrl, outputExpiry, renderReceiptId]);
      const record = exportRow(result.rows[0]);
      await this._record(client, actor, workspace, "export.created", "export", record.id, { revisionId: revision, renderTaskId: renderTask, approvalId: approval });
      return record;
    });
  }

  async listExports(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM exports WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC
    `, [workspace]);
    return result.rows.map(exportRow);
  }

  async getExport(actor, workspaceId, exportId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(
      "SELECT * FROM exports WHERE workspace_id = $1 AND id = $2",
      [workspace, required(exportId, "exportId")]
    );
    if (result.rowCount === 0) throw new ResourceNotFoundError();
    return exportRow(result.rows[0]);
  }

  async getExportStatus(actor, workspaceId, exportId) {
    return this.getExport(actor, workspaceId, exportId);
  }

  async setExportDownload(actor, exportId, { downloadUrl, expiresAt } = {}) {
    const id = required(exportId, "exportId");
    if (!URL.canParse(downloadUrl) || new URL(downloadUrl).protocol !== "https:") throw new ValidationError("downloadUrl must be an HTTPS URL");
    const expiry = required(expiresAt, "expiresAt");
    return this._transaction(async (client) => {
      const selected = await client.query("SELECT * FROM exports WHERE id = $1", [id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      const workspace = selected.rows[0].workspace_id;
      await this._workspace(client, actor, workspace, true);
      const valid = await client.query(`
        SELECT 1 FROM exports e
        JOIN revisions r ON r.workspace_id = e.workspace_id AND r.id = e.revision_id
        JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
        JOIN approvals a ON a.workspace_id = e.workspace_id AND a.id = e.approval_id
        JOIN tasks t ON t.workspace_id = e.workspace_id AND t.id = e.render_task_id
        JOIN workspace_memberships m ON m.workspace_id = a.workspace_id AND m.user_id = a.decided_by_subject_id
        WHERE e.workspace_id = $1 AND e.id = $2 AND e.state IN ('queued', 'in_progress')
          AND p.version = r.version + 1 AND a.state = 'approved' AND m.role IN ('owner', 'admin')
          AND a.revision_id = e.revision_id AND a.render_task_id = e.render_task_id
          AND t.revision_id = e.revision_id AND t.type = 'render' AND t.status = 'succeeded'
        FOR UPDATE OF p, e, r, a, t, m
      `, [workspace, id]);
      if (valid.rowCount === 0) throw new ApprovalRequiredError();
      const result = await client.query(`
        UPDATE exports
        SET state = 'succeeded', download_url = $2, download_url_expires_at = $3::timestamptz, updated_at = now()
        WHERE id = $1 RETURNING *
      `, [id, downloadUrl, expiry]);
      await this._record(client, actor, workspace, "export.succeeded", "export", id);
      return exportRow(result.rows[0]);
    });
  }

  async getExportDownload(actor, workspaceId, exportId) {
    const workspace = required(workspaceId, "workspaceId");
    const id = required(exportId, "exportId");
    return this._transaction(async (client) => {
      await this._workspace(client, actor, workspace);
      const result = await client.query(`
        SELECT e.* FROM exports e
        JOIN revisions r ON r.workspace_id = e.workspace_id AND r.id = e.revision_id
        JOIN projects p ON p.workspace_id = r.workspace_id AND p.id = r.project_id
        JOIN approvals a ON a.workspace_id = e.workspace_id AND a.id = e.approval_id
        JOIN tasks t ON t.workspace_id = e.workspace_id AND t.id = e.render_task_id
        JOIN workspace_memberships m ON m.workspace_id = a.workspace_id AND m.user_id = a.decided_by_subject_id
        WHERE e.workspace_id = $1 AND e.id = $2
          AND p.version = r.version + 1 AND a.state = 'approved' AND m.role IN ('owner', 'admin')
          AND a.revision_id = e.revision_id AND a.render_task_id = e.render_task_id
          AND t.revision_id = e.revision_id AND t.type = 'render' AND t.status = 'succeeded'
        FOR UPDATE OF p, e, r, a, t, m
      `, [workspace, id]);
      if (result.rowCount === 0) {
        const exists = await client.query("SELECT 1 FROM exports WHERE workspace_id = $1 AND id = $2", [workspace, id]);
        if (exists.rowCount === 0) throw new ResourceNotFoundError();
        throw new ApprovalRequiredError();
      }
      const record = exportRow(result.rows[0]);
      if (record.state !== "succeeded" || !record.downloadUrl || !record.downloadUrlExpiresAt) {
        throw new DependencyUnavailableError();
      }
      if (Date.parse(record.downloadUrlExpiresAt) <= Date.parse(this.clock())) {
        if (!this.objectStore) throw new DependencyUnavailableError();
        const output = await client.query(`SELECT a.object_key FROM tasks t JOIN assets a ON a.workspace_id = t.workspace_id AND a.id = t.preview_asset_id WHERE t.workspace_id = $1 AND t.id = $2 AND a.status = 'ready'`, [workspace, record.renderTaskId]);
        if (output.rowCount === 0) throw new DependencyUnavailableError();
        const freshUrl = this.objectStore.downloadUrl(output.rows[0].object_key);
        const freshExpiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        const updated = await client.query("UPDATE exports SET download_url = $3, download_url_expires_at = $4 WHERE workspace_id = $1 AND id = $2 RETURNING *", [workspace, id, freshUrl, freshExpiry]);
        return exportRow(updated.rows[0]);
      }
      return record;
    });
  }

  async recordUsageReference(actor, { workspaceId, taskId = null, units, kind = "task", reference = null } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    if (!Number.isFinite(units) || units < 0) throw new ValidationError("units must be non-negative");
    return this._transaction(async (client) => {
      await this._workspace(client, actor, workspace);
      if (taskId !== null) {
        const task = await client.query("SELECT 1 FROM tasks WHERE workspace_id = $1 AND id = $2", [workspace, taskId]);
        if (task.rowCount === 0) throw new ResourceNotFoundError();
      }
      const result = await client.query(`
        INSERT INTO usage_references(id, workspace_id, task_id, units, kind, reference)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
      `, [`usage_${this.idFactory()}`, workspace, taskId, units, required(kind, "kind"), reference]);
      await this._record(client, actor, workspace, "usage.recorded", "usage_reference", result.rows[0].id);
      return usageRow(result.rows[0]);
    });
  }

  async listAuditRecords(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM audit_records
      WHERE workspace_id = $1
      ORDER BY created_at, id
    `, [workspace]);
    return result.rows.map((row) => sanitize(auditRow(row)));
  }

  async listUsageReferences(actor, workspaceId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM usage_references
      WHERE workspace_id = $1
      ORDER BY created_at, id
    `, [workspace]);
    return result.rows.map(usageRow);
  }
}

function required(value, field) {
  if (typeof value !== "string" || value.trim() === "") throw new ValidationError(`${field} is required`);
  return value.trim();
}

function bigintToken(value) {
  const token = String(value ?? "");
  if (!/^(0|[1-9][0-9]*)$/.test(token)) throw new ValidationError("leaseToken is invalid");
  return token;
}

function fingerprintValue(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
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

function normalizeUploadIntent(value) {
  if (!isPlainObject(value)) throw new ValidationError("uploadIntent must be an object");
  const contentType = required(value.contentType ?? value.content_type, "uploadIntent.contentType");
  const byteSize = value.byteSize ?? value.byte_size;
  if (!Number.isInteger(byteSize) || byteSize < 1) throw new ValidationError("uploadIntent.byteSize must be a positive integer");
  return { contentType, byteSize };
}

function validateByteSize(value) {
  if (!Number.isInteger(value) || value < 0) throw new ValidationError("byteSize must be a non-negative integer");
  return value;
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

function optionalBoundedId(value, field) {
  return value === undefined || value === null ? null : boundedRequired(value, field, 128);
}

function captionLanguage(value) {
  if (typeof value !== "string") return "zh-CN";
  const language = value.trim().slice(0, 35);
  return language.length >= 2 ? language : "zh-CN";
}

function syntheticObjectSigner({ assetId, purpose, index = null, expiresAt }) {
  const suffix = index === null ? "" : `-${index}`;
  return `https://objects.auto-cut.invalid/${purpose}/${encodeURIComponent(assetId)}${suffix}?expires=${encodeURIComponent(expiresAt)}`;
}

function mediaProjection(controlPlane, asset) {
  if (asset.kind !== "video" || asset.status !== "ready") return undefined;
  const source = isPlainObject(asset.metadata?.media) ? asset.metadata.media : asset.metadata ?? {};
  const expiresAt = new Date(new Date(controlPlane.clock()).getTime() + 60 * 60 * 1000).toISOString();
  const contentType = asset.contentType ?? (typeof source.contentType === "string" ? source.contentType : "video/mp4");
  const width = Number.isInteger(source.width) && source.width > 0 ? source.width : 1080;
  const height = Number.isInteger(source.height) && source.height > 0 ? source.height : 1920;
  const durationValue = source.durationMs ?? source.duration_ms;
  const durationMs = Number.isInteger(durationValue) && durationValue >= 0 ? durationValue : 1000;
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

function isPrivateObjectKey(value, workspaceId) {
  return typeof value === "string" && value.startsWith(`private/${workspaceId}/`) && !value.includes("?") && !value.includes("://");
}

function privateCandidateReceipt(receipt, workspaceId) {
  if (!isPlainObject(receipt)) throw new ValidationError("candidate receipt is invalid");
  const objectKey = receipt.object_key ?? receipt.objectKey;
  const contentType = receipt.mime_type ?? receipt.content_type ?? receipt.contentType;
  const byteSize = receipt.byte_size ?? receipt.byteSize;
  if (!isPrivateObjectKey(objectKey, workspaceId) || contentType !== "video/mp4" || !Number.isInteger(byteSize) || byteSize < 1 ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(receipt.sha256) || receipt.access !== "private") {
    throw new ValidationError("candidate receipt is invalid");
  }
  return {
    objectKey,
    contentType,
    byteSize,
    etag: typeof receipt.etag === "string" ? redactString(receipt.etag, 512) : null,
    media: isPlainObject(receipt.media) ? receipt.media : {}
  };
}

function storyboardDirection(effect, index) {
  const direction = effect?.kind === "storyboard" && Array.isArray(effect.storyboard?.directions)
    ? effect.storyboard.directions[index]
    : null;
  return isPlainObject(direction) ? {
    label: typeof direction.label === "string" ? direction.label : "",
    summary: typeof direction.summary === "string" ? direction.summary : "",
    mood: typeof direction.mood === "string" ? direction.mood : ""
  } : null;
}

function assetForApi(controlPlane, asset) {
  const result = {
    id: asset.id,
    workspaceId: asset.workspaceId,
    projectId: asset.projectId,
    kind: asset.kind,
    metadata: structuredClone(asset.metadata),
    status: asset.status,
    contentType: asset.contentType,
    byteSize: asset.byteSize,
    createdAt: asset.createdAt
  };
  if (["pending_upload", "uploading"].includes(asset.status)) {
    const expiresAt = new Date(new Date(controlPlane.clock()).getTime() + 60 * 60 * 1000).toISOString();
    result.upload = {
      uploadId: asset.uploadId,
      uploadUrl: controlPlane.signObjectUrl({ assetId: asset.id, objectKey: asset.objectKey, purpose: "upload", contentType: asset.contentType, expiresAt }),
      method: "PUT",
      headers: { "Content-Type": asset.contentType ?? "application/octet-stream" },
      expiresAt
    };
  }
  const media = mediaProjection(controlPlane, asset);
  if (media) result.media = media;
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
    if (field === "code" && typeof value === "string") result.code = redactString(value, 128);
    else if (field === "message" && typeof value === "string") result.message = redactString(value, 500);
    else if (field === "retryable" && typeof value === "boolean") result.retryable = value;
    else if (["stage", "operation", "request_id"].includes(field) && typeof value === "string") result[field] = redactString(value, 500);
    else if (field === "percent" && Number.isInteger(value) && value >= 0 && value <= 100) result.percent = value;
    else if (["attempt", "provider_status"].includes(field) && typeof value === "number" && Number.isFinite(value)) result[field] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function projectPersistableData(value, seen = new WeakSet()) {
  const safe = sanitize(value);
  return projectSafeValue(safe, seen);
}

function projectTaskInput(type, input) {
  if (type !== "generation") return projectPersistableData(input);
  if (!isPlainObject(input)) return {};
  const candidate = isPlainObject(input.providerRequest)
    ? input.providerRequest
    : isPlainObject(input.provider_request)
      ? input.provider_request
      : input;
  const request = {};
  for (const field of ["provider", "model", "kind", "prompt", "aspect_ratio"]) {
    if (typeof candidate[field] === "string" && candidate[field].trim()) {
      request[field] = redactString(candidate[field], field === "prompt" ? 4000 : 256);
    }
  }
  if (Number.isInteger(candidate.duration_seconds) && candidate.duration_seconds > 0 && candidate.duration_seconds <= 3600) {
    request.duration_seconds = candidate.duration_seconds;
  }
  if (Array.isArray(candidate.inputs)) {
    request.inputs = candidate.inputs.slice(0, 32).filter(isPlainObject).map((entry) => {
      const projected = {};
      for (const field of ["asset_id", "kind"]) {
        if (typeof entry[field] === "string" && entry[field].trim()) projected[field] = redactString(entry[field], 256);
      }
      return projected;
    });
  }
  request.options = {};
  return Object.keys(request).length > 1 ? { providerRequest: request } : {};
}

function projectSafeValue(value, seen) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const result = value.map((nested) => projectSafeValue(nested, seen));
    seen.delete(value);
    return result;
  }
  if (!isPlainObject(value) || seen.has(value)) return null;
  seen.add(value);
  const result = {};
  for (const [key, nested] of Object.entries(value)) {
    const normalized = normalizeKey(key);
    if (!FORBIDDEN_PERSISTED_KEYS.has(normalized) && !normalized.startsWith("provider") && !normalized.endsWith("headers")) {
      result[key] = projectSafeValue(nested, seen);
    }
  }
  seen.delete(value);
  return result;
}

function normalizeKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function workspaceRow(row) {
  return { id: row.id, name: row.name, createdAt: iso(row.created_at) };
}

function membershipRow(row) {
  return { workspaceId: row.workspace_id, userId: row.user_id, role: row.role, createdAt: iso(row.created_at) };
}

function projectRow(row) {
  const currentRevision = row.current_revision_id ? { revisionId: row.current_revision_id, revisionVersion: row.current_revision_version, fencingToken: row.version } : undefined;
  return { id: row.id, workspaceId: row.workspace_id, name: row.name, description: row.description, brief: row.brief ?? null, currentRevision, version: row.version, createdAt: iso(row.created_at) };
}

function revisionRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, projectId: row.project_id, version: row.version,
    manifest: row.manifest, projection: workflowProjection(row.manifest), createdAt: iso(row.created_at)
  };
}

function assetRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, projectId: row.project_id, kind: row.kind,
    objectKey: row.object_key, uploadIntent: row.upload_intent, metadata: row.metadata,
    status: row.status ?? (row.upload_intent ? "pending_upload" : "ready"),
    uploadId: row.upload_id ?? (row.upload_intent ? `upload_${row.id}` : null),
    contentType: row.content_type ?? row.upload_intent?.contentType ?? row.upload_intent?.content_type ?? null,
    byteSize: row.byte_size ?? row.upload_intent?.byteSize ?? row.upload_intent?.byte_size ?? null,
    etag: row.etag ?? null,
    createdAt: iso(row.created_at)
  };
}

function templateRow(row) {
  return { id: row.id, workspaceId: row.workspace_id, name: row.name, manifest: row.manifest, createdAt: iso(row.created_at) };
}

function taskRow(row) {
  const task = {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    revisionId: row.revision_id,
    revisionVersion: row.revision_version ?? null,
    fencingToken: row.fencing_token ?? null,
    operation: row.operation ?? null,
    parentTaskId: row.parent_task_id,
    templateId: row.template_id,
    type: row.type,
    timeoutSeconds: row.timeout_seconds,
    maxRetries: row.max_retries,
    retryCount: row.retry_count,
    attempt: row.attempt,
    status: row.status,
    statusReference: row.status_reference,
    input: row.input,
    progress: row.progress ?? null,
    stages: row.stages ?? [],
    mediaAssetId: row.media_asset_id ?? null,
    previewAssetId: row.preview_asset_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
  if (row.result !== null && row.result !== undefined) task.result = row.result;
  if (row.effect !== null && row.effect !== undefined) task.effect = row.effect;
  if (row.error !== null && row.error !== undefined) task.error = row.error;
  return task;
}

function approvalRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, revisionId: row.revision_id,
    renderTaskId: row.render_task_id, state: row.state,
    decidedBySubjectId: row.decided_by_subject_id ?? null, createdAt: iso(row.created_at)
  };
}

function exportRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, revisionId: row.revision_id,
    renderTaskId: row.render_task_id, approvalId: row.approval_id, profile: row.profile,
    state: row.state, downloadUrl: row.download_url,
    downloadUrlExpiresAt: row.download_url_expires_at ? iso(row.download_url_expires_at) : null,
    createdAt: iso(row.created_at)
  };
}

function usageRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, taskId: row.task_id,
    units: Number(row.units), kind: row.kind, reference: row.reference, createdAt: iso(row.created_at)
  };
}

function auditRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, actorUserId: row.actor_user_id,
    action: row.action, entityType: row.entity_type, entityId: row.entity_id,
    metadata: row.metadata, createdAt: iso(row.created_at)
  };
}

function projectDescription(value) {
  if (typeof value !== "string" || value.length > 2000) throw new ValidationError("description is invalid");
  return value;
}

function normalizeBrief(value) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) throw new ValidationError("brief must be an object");
  const category = (name) => {
    const item = value[name];
    if (!isPlainObject(item) || typeof item.value !== "string" || item.value.length < 1 || item.value.length > 100) throw new ValidationError(`brief.${name} is invalid`);
    if (item.value === "custom") {
      if (typeof item.customLabel !== "string" || item.customLabel.length < 1 || item.customLabel.length > 100) throw new ValidationError(`brief.${name}.customLabel is invalid`);
      return { value: item.value, customLabel: item.customLabel };
    }
    if (item.customLabel !== undefined) throw new ValidationError(`brief.${name}.customLabel is invalid`);
    return { value: item.value };
  };
  for (const key of ["targetAudience", "primaryMessage"]) {
    if (typeof value[key] !== "string" || value[key].length < 1 || value[key].length > 1000) throw new ValidationError(`brief.${key} is invalid`);
  }
  return { industry: category("industry"), creativePurpose: category("creativePurpose"), targetAudience: value.targetAudience, primaryMessage: value.primaryMessage };
}

function generationSuccessEffect(task, result) {
  if (!isPlainObject(result)) throw new ValidationError("generation result must be an object");
  if (task.operation === "description_suggestion") {
    const suggestion = result.suggestion ?? result;
    if (!isPlainObject(suggestion) || typeof suggestion.base_description !== "string" || suggestion.base_description.length > 2000 || typeof suggestion.suggested_description !== "string" || suggestion.suggested_description.length < 1 || suggestion.suggested_description.length > 2000) throw new ValidationError("description suggestion is invalid");
    return { kind: "description_suggestion", suggestion: { base_description: suggestion.base_description, suggested_description: suggestion.suggested_description } };
  }
  if (task.operation === "storyboard_generation") {
    const storyboard = result.storyboard ?? result;
    if (!isPlainObject(storyboard) || !Array.isArray(storyboard.scenes) || storyboard.scenes.length !== 4 || !Array.isArray(storyboard.directions) || storyboard.directions.length !== 3) throw new ValidationError("storyboard result requires four scenes and three directions");
    const scenes = storyboard.scenes.map((scene) => {
      if (!isPlainObject(scene) || Object.keys(scene).some((key) => !["purpose", "duration_seconds", "visual", "narration"].includes(key)) || typeof scene.purpose !== "string" || scene.purpose.length < 1 || scene.purpose.length > 100 || !Number.isInteger(scene.duration_seconds) || scene.duration_seconds < 1 || scene.duration_seconds > 60 || typeof scene.visual !== "string" || scene.visual.length < 1 || scene.visual.length > 2000 || typeof scene.narration !== "string" || scene.narration.length > 2000) throw new ValidationError("storyboard scene is invalid");
      return { purpose: scene.purpose, duration_seconds: scene.duration_seconds, visual: scene.visual, narration: scene.narration };
    });
    const directions = storyboard.directions.map((direction) => {
      if (!isPlainObject(direction) || Object.keys(direction).some((key) => !["label", "summary", "mood"].includes(key)) || typeof direction.label !== "string" || direction.label.length < 1 || direction.label.length > 100 || typeof direction.summary !== "string" || direction.summary.length < 1 || direction.summary.length > 1000 || typeof direction.mood !== "string" || direction.mood.length < 1 || direction.mood.length > 100) throw new ValidationError("storyboard direction is invalid");
      return { label: direction.label, summary: direction.summary, mood: direction.mood };
    });
    return { kind: "storyboard", storyboard: { scenes, directions } };
  }
  if (task.operation === "candidate_generation") {
    const candidate = result.candidate;
    const receipt = result.receipt;
    if (!isPlainObject(candidate) || Object.keys(candidate).some((key) => !["name", "summary", "duration", "mood"].includes(key)) || typeof candidate.name !== "string" || candidate.name.length < 1 || candidate.name.length > 200 || typeof candidate.summary !== "string" || candidate.summary.length < 1 || candidate.summary.length > 2000 || typeof candidate.duration !== "string" || candidate.duration.length > 50 || typeof candidate.mood !== "string" || candidate.mood.length < 1 || candidate.mood.length > 100 || !isPlainObject(receipt)) throw new ValidationError("candidate result is invalid");
    return { kind: "candidate_asset", _candidate: candidate, _receipt: receipt };
  }
  throw new ValidationError("generation operation is invalid");
}

function generationRevisionManifest(task, effect) {
  if (effect.kind === "description_suggestion") return { description_suggestion: effect.suggestion };
  if (effect.kind === "candidate_asset") return { projection: { scenes: [], candidates: [{ id: effect.candidate_asset_id, name: "candidate", summary: "", duration: "", mood: "" }], selectedCandidateId: effect.candidate_asset_id } };
  return { projection: { scenes: effect.storyboard.scenes.map((scene, index) => ({ id: `scene-${index + 1}`, purpose: scene.purpose, duration: `${scene.duration_seconds}s`, visual: scene.visual, narration: scene.narration })), candidates: effect.storyboard.directions.map((direction, index) => ({ id: `direction-${index + 1}`, name: direction.label, summary: direction.summary, duration: "", mood: direction.mood })) } };
}

function pageLimit(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) {
    throw new ValidationError(`limit must be between 1 and ${MAX_PAGE_LIMIT}`);
  }
  return value;
}

function encodeCursor(collection, scope, position) {
  return Buffer.from(JSON.stringify({ v: 1, collection, scope, ...position }), "utf8").toString("base64url");
}

function decodeCursor(cursor, collection, scope) {
  if (cursor === null || cursor === undefined) return null;
  if (typeof cursor !== "string" || cursor.length > 512) throw new ValidationError("cursor is invalid");
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!isPlainObject(value) || value.v !== 1 || value.collection !== collection || value.scope !== scope || typeof value.id !== "string") {
      throw new Error("invalid cursor shape");
    }
    if (collection === "revisions") {
      if (!Number.isInteger(value.version) || value.version < 1) throw new Error("invalid revision cursor");
      return { version: value.version, id: value.id };
    }
    if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) throw new Error("invalid timestamp cursor");
    return { createdAt: value.createdAt, id: value.id };
  } catch {
    throw new ValidationError("cursor is invalid");
  }
}

function pageResult(rows, limit, mapper, position, collection, scope) {
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: visible.map(mapper),
    nextCursor: hasMore ? encodeCursor(collection, scope, position(visible.at(-1))) : null
  };
}
