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
const TASK_DETAIL_FIELDS = new Set(["code", "message", "retryable", "stage", "operation", "attempt", "provider_status", "request_id"]);
const FORBIDDEN_PERSISTED_KEYS = new Set([
  "credentials", "password", "secret", "token", "apikey", "authorization",
  "headers", "providerheaders", "providerpayload", "providerresponse",
  "rawproviderresponse", "signedproviderurl", "signedurl", "resulturl"
]);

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
    idFactory = () => randomUUID()
  } = {}) {
    if (pool && connection) throw new TypeError("Provide pool or connection, not both");
    this.pool = pool ?? createPostgresPool({ ...poolOptions, ...(connection ? { connectionString: connection } : {}) });
    this.migrations = migrations;
    this.idFactory = idFactory;
    this.ready = false;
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
      asset: ["SELECT * FROM assets WHERE id = $1", assetRow],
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

  async createProject(actor, { workspaceId, name, description = "", idempotencyKey } = {}) {
    const id = required(workspaceId, "workspaceId");
    const safeName = required(name, "name");
    return this._idempotent({
      tenantScope: id, workspaceId: id, operationScope: "project.create", key: idempotencyKey,
      input: { name: safeName, description }, resourceType: "project"
    }, async (client) => {
      await this._workspace(client, actor, id);
      const result = await client.query(`
        INSERT INTO projects(id, workspace_id, name, description)
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `, [`project_${this.idFactory()}`, id, safeName, description]);
      const project = projectRow(result.rows[0]);
      await this._record(client, actor, id, "project.created", "project", project.id);
      return project;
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
      await client.query("UPDATE projects SET version = version + 1 WHERE workspace_id = $1 AND id = $2", [workspace, project]);
      const revision = revisionRow(result.rows[0]);
      await this._record(client, actor, workspace, "revision.created", "revision", revision.id, { projectId: project, version: revision.version });
      return revision;
    });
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
    const safeUploadIntent = uploadIntent === null ? null : projectPersistableData(uploadIntent);
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "asset.create", key: idempotencyKey,
      input: { projectId: project, kind, objectKey, uploadIntent: safeUploadIntent, metadata: safeMetadata }, resourceType: "asset"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const exists = await client.query("SELECT 1 FROM projects WHERE workspace_id = $1 AND id = $2", [workspace, project]);
      if (exists.rowCount === 0) throw new ResourceNotFoundError();
      const result = await client.query(`
        INSERT INTO assets(id, workspace_id, project_id, kind, object_key, upload_intent, metadata)
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
        RETURNING *
      `, [
        `asset_${this.idFactory()}`, workspace, project, required(kind, "kind"),
        objectKey === null ? null : required(objectKey, "objectKey"),
        JSON.stringify(safeUploadIntent), JSON.stringify(safeMetadata)
      ]);
      const asset = assetRow(result.rows[0]);
      await this._record(client, actor, workspace, "asset.created", "asset", asset.id);
      return asset;
    });
  }

  async getAsset(actor, assetId) {
    const result = await this.pool.query("SELECT * FROM assets WHERE id = $1", [required(assetId, "assetId")]);
    if (result.rowCount === 0) return null;
    await this._workspace(this.pool, actor, result.rows[0].workspace_id);
    return assetRow(result.rows[0]);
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
    const safeInput = projectPersistableData(input);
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
          SELECT project_id FROM revisions WHERE workspace_id = $1 AND id = $2
        `, [workspace, revisionId]);
        if (revision.rowCount === 0 || (projectId && projectId !== revision.rows[0].project_id)) throw new ResourceNotFoundError();
        projectId ??= revision.rows[0].project_id;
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

  async claimTask({ workerId, leaseSeconds = 60, workspaceId = null } = {}) {
    const worker = required(workerId, "workerId");
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
      throw new ValidationError("leaseSeconds must be between 1 and 3600");
    }
    return this._transaction(async (client) => {
      await this._sweepExpiredTasks(client, workspaceId);
      const values = [];
      let workspacePredicate = "";
      if (workspaceId !== null) {
        values.push(required(workspaceId, "workspaceId"));
        workspacePredicate = `AND workspace_id = $${values.length}`;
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
      const statusReference = {
        state,
        source: "worker",
        detail: safeError,
        updatedAt: new Date().toISOString()
      };
      const updated = await client.query(`
        UPDATE tasks
        SET status = $6, status_reference = $7::jsonb,
            result = $8::jsonb, error = $9::jsonb, updated_at = now(),
            lease_owner = NULL, lease_expires_at = NULL
        WHERE workspace_id = $1 AND id = $2 AND status = 'in_progress'
          AND lease_owner = $3 AND lease_token = $4::bigint
          AND lease_expires_at > now() AND deadline_at > now()
          AND $5::boolean
        RETURNING *
      `, [
        workspace, id, worker, token, true, state, JSON.stringify(statusReference),
        JSON.stringify(safeResult), JSON.stringify(safeError)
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

  async recordApproval(actor, { workspaceId, revisionId, renderTaskId, idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const revision = required(revisionId, "revisionId");
    const renderTask = required(renderTaskId, "renderTaskId");
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "approval.create", key: idempotencyKey,
      input: { revisionId: revision, renderTaskId: renderTask }, resourceType: "approval"
    }, async (client) => {
      await this._workspace(client, actor, workspace, true);
      const valid = await client.query(`
        SELECT 1 FROM revisions r
        JOIN tasks t ON t.workspace_id = r.workspace_id AND t.revision_id = r.id
        WHERE r.workspace_id = $1 AND r.id = $2 AND t.id = $3
          AND t.type = 'render' AND t.status = 'succeeded'
      `, [workspace, revision, renderTask]);
      if (valid.rowCount === 0) throw new StaleRevisionError();
      const result = await client.query(`
        INSERT INTO approvals(id, workspace_id, revision_id, render_task_id, state)
        VALUES ($1, $2, $3, $4, 'approved') RETURNING *
      `, [`approval_${this.idFactory()}`, workspace, revision, renderTask]);
      const approval = approvalRow(result.rows[0]);
      await this._record(client, actor, workspace, "approval.recorded", "approval", approval.id, { revisionId: revision, renderTaskId: renderTask });
      return approval;
    });
  }

  async createExport(actor, { workspaceId, revisionId, renderTaskId, approvalId, profile = "default", idempotencyKey } = {}) {
    const workspace = required(workspaceId, "workspaceId");
    const revision = required(revisionId, "revisionId");
    const renderTask = required(renderTaskId, "renderTaskId");
    const approval = required(approvalId, "approvalId");
    const safeProfile = required(profile, "profile");
    return this._idempotent({
      tenantScope: workspace, workspaceId: workspace, operationScope: "export.create", key: idempotencyKey,
      input: { revisionId: revision, renderTaskId: renderTask, approvalId: approval, profile: safeProfile }, resourceType: "export"
    }, async (client) => {
      await this._workspace(client, actor, workspace);
      const valid = await client.query(`
        SELECT 1
        FROM approvals a
        JOIN tasks t ON t.workspace_id = a.workspace_id AND t.id = a.render_task_id
        WHERE a.workspace_id = $1 AND a.id = $2 AND a.revision_id = $3
          AND a.render_task_id = $4 AND a.state = 'approved'
          AND t.revision_id = $3 AND t.type = 'render' AND t.status = 'succeeded'
      `, [workspace, approval, revision, renderTask]);
      if (valid.rowCount === 0) throw new ApprovalRequiredError();
      const result = await client.query(`
        INSERT INTO exports(id, workspace_id, revision_id, render_task_id, approval_id, profile, state)
        VALUES ($1, $2, $3, $4, $5, $6, 'queued') RETURNING *
      `, [`export_${this.idFactory()}`, workspace, revision, renderTask, approval, safeProfile]);
      const record = exportRow(result.rows[0]);
      await this._record(client, actor, workspace, "export.created", "export", record.id, { revisionId: revision, renderTaskId: renderTask, approvalId: approval });
      return record;
    });
  }

  async setExportDownload(actor, exportId, { downloadUrl, expiresAt } = {}) {
    const id = required(exportId, "exportId");
    if (!URL.canParse(downloadUrl) || new URL(downloadUrl).protocol !== "https:") throw new ValidationError("downloadUrl must be an HTTPS URL");
    const expiry = required(expiresAt, "expiresAt");
    return this._transaction(async (client) => {
      const selected = await client.query("SELECT * FROM exports WHERE id = $1 FOR UPDATE", [id]);
      if (selected.rowCount === 0) throw new ResourceNotFoundError();
      await this._workspace(client, actor, selected.rows[0].workspace_id, true);
      const result = await client.query(`
        UPDATE exports
        SET state = 'succeeded', download_url = $2, download_url_expires_at = $3::timestamptz, updated_at = now()
        WHERE id = $1 RETURNING *
      `, [id, downloadUrl, expiry]);
      await this._record(client, actor, selected.rows[0].workspace_id, "export.succeeded", "export", id);
      return exportRow(result.rows[0]);
    });
  }

  async getExportDownload(actor, workspaceId, exportId) {
    const workspace = required(workspaceId, "workspaceId");
    await this._workspace(this.pool, actor, workspace);
    const result = await this.pool.query(`
      SELECT * FROM exports WHERE workspace_id = $1 AND id = $2
    `, [workspace, required(exportId, "exportId")]);
    if (result.rowCount === 0) throw new ResourceNotFoundError();
    const record = exportRow(result.rows[0]);
    if (record.state !== "succeeded" || !record.downloadUrl || !record.downloadUrlExpiresAt) {
      throw new DependencyUnavailableError();
    }
    return record;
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
    else if (["attempt", "provider_status"].includes(field) && typeof value === "number" && Number.isFinite(value)) result[field] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function projectPersistableData(value, seen = new WeakSet()) {
  const safe = sanitize(value);
  return projectSafeValue(safe, seen);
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
  return { id: row.id, workspaceId: row.workspace_id, name: row.name, description: row.description, version: row.version, createdAt: iso(row.created_at) };
}

function revisionRow(row) {
  return { id: row.id, workspaceId: row.workspace_id, projectId: row.project_id, version: row.version, manifest: row.manifest, createdAt: iso(row.created_at) };
}

function assetRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, projectId: row.project_id, kind: row.kind,
    objectKey: row.object_key, uploadIntent: row.upload_intent, metadata: row.metadata, createdAt: iso(row.created_at)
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
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
  if (row.result !== null && row.result !== undefined) task.result = row.result;
  if (row.error !== null && row.error !== undefined) task.error = row.error;
  return task;
}

function approvalRow(row) {
  return {
    id: row.id, workspaceId: row.workspace_id, revisionId: row.revision_id,
    renderTaskId: row.render_task_id, state: row.state, createdAt: iso(row.created_at)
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
