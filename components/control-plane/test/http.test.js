import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { request as nodeRequest } from "node:http";
import { once } from "node:events";
import { ControlPlane } from "../src/index.js";
import { createHttpService } from "../src/http.js";

const OWNER = { userId: "owner" };

async function fixture(t) {
  let sequence = 0;
  const controlPlane = new ControlPlane({ idFactory: () => `id-${++sequence}` });
  const workspace = controlPlane.createWorkspace(OWNER, { name: "Primary" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "admin", role: "admin" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "member", role: "member" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "viewer", role: "viewer" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "worker-service", role: "worker" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "renderer-local", role: "worker" });
  controlPlane.addWorkspaceMember(OWNER, { workspaceId: workspace.id, userId: "service-admin", role: "admin" });
  const secondary = controlPlane.createWorkspace(OWNER, { name: "Secondary" });

  const principals = new Map([
    ["owner-token", principal("owner", [membership(workspace.id, "owner"), membership(secondary.id, "owner")])],
    ["admin-token", principal("admin", [membership(workspace.id, "admin")])],
    ["member-token", principal("member", [membership(workspace.id, "member")])],
    ["viewer-token", principal("viewer", [membership(workspace.id, "viewer")])],
    ["stale-owner-token", principal("viewer", [membership(workspace.id, "owner")])],
    ["worker-token", principal("worker-service", [membership(workspace.id, "worker")], "service")],
    ["renderer-token", principal("renderer-local", [membership(workspace.id, "worker")], "service")],
    ["service-admin-token", principal("service-admin", [membership(workspace.id, "admin")], "service")],
    ["service-token", principal("service", [], "service")],
    ["outsider-token", principal("outsider", [])],
    ["ghost-token", principal("ghost", [membership("ws_ghost", "owner")])]
  ]);
  const service = createHttpService({
    controlPlane,
    port: 0,
    verifyBearer: async (token) => structuredClone(principals.get(token) ?? null)
  });
  const address = await service.start();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => service.stop());
  return { controlPlane, workspace, secondary, service, baseUrl };
}

test("health, readiness, and trusted principal authentication follow the public contract", async (t) => {
  const controlPlane = new ControlPlane();
  const service = createHttpService({ controlPlane, port: 0, verifyBearer: async () => null });
  assert.deepEqual(service.readiness(), {
    status: "not_ready",
    dependencies: { http_listener: "not_ready", in_memory_repository: "ready" }
  });
  const address = await service.start();
  t.after(() => service.stop());
  const baseUrl = `http://127.0.0.1:${address.port}`;

  assert.deepEqual(await jsonRequest(baseUrl, "/healthz"), { status: 200, body: { status: "ok" } });
  assert.deepEqual(await jsonRequest(baseUrl, "/readyz"), {
    status: 200,
    body: { status: "ready", dependencies: { http_listener: "ready", in_memory_repository: "ready" } }
  });
  assert.deepEqual(await jsonRequest(baseUrl, "/v1/principal"), {
    status: 401,
    body: { error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required", retryable: false } }
  });

  await service.stop();
  assert.equal(service.readiness().status, "not_ready");
});

test("generation capability discovery is workspace-scoped and provider-neutral", async (t) => {
  const { baseUrl, workspace, secondary } = await fixture(t);
  const allowed = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/generation-capabilities`, { token: "viewer-token" });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.items.some((entry) => entry.provider === "deepseek"), true);
  assert.doesNotMatch(JSON.stringify(allowed.body), /(credential|secret|token|authorization|url)/i);
  const denied = await jsonRequest(baseUrl, `/v1/workspaces/${secondary.id}/generation-capabilities`, { token: "viewer-token" });
  assert.deepEqual(denied, { status: 404, body: { error: { code: "RESOURCE_NOT_FOUND", message: "Resource not found", retryable: false } } });
});

test("project generation HTTP routes enforce fences, idempotency, roles, and public DTOs", async (t) => {
  const { baseUrl, controlPlane, workspace } = await fixture(t);
  const project = controlPlane.createProject(OWNER, { workspaceId: workspace.id, name: "Generation" });
  controlPlane.createRevision(OWNER, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "http-generation-source" });
  const brief = { industry: { value: "retail" }, creative_purpose: { value: "promotion" }, target_audience: "customers", primary_message: "Synthetic" };
  const updated = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.id}`, { method: "PUT", token: "owner-token", idempotencyKey: "http-generation-update", headers: { "If-Match": '"2"' }, body: { description: "Source", brief } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.current_revision.fencing_token, 3);
  const replay = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.id}`, { method: "PUT", token: "owner-token", idempotencyKey: "http-generation-update", headers: { "If-Match": '"2"' }, body: { description: "Source", brief } });
  assert.deepEqual(replay.body, updated.body);
  const stale = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.id}`, { method: "PUT", token: "owner-token", idempotencyKey: "http-generation-stale", headers: { "If-Match": '"2"' }, body: { description: "Source", brief } });
  assert.equal(stale.status, 409);
  const task = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.id}/storyboard-generations`, { method: "POST", token: "owner-token", idempotencyKey: "http-storyboard-task", body: { revision_id: updated.body.current_revision.revision_id, revision_version: updated.body.current_revision.revision_version, fencing_token: updated.body.current_revision.fencing_token, provider: { provider: "deepseek", model: "deepseek-v4-flash" } } });
  assert.equal(task.status, 202);
  assert.equal(task.body.operation, "storyboard_generation");
  const viewer = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.id}/storyboard-generations`, { method: "POST", token: "viewer-token", idempotencyKey: "http-storyboard-viewer", body: { revision_id: updated.body.current_revision.revision_id, revision_version: updated.body.current_revision.revision_version, fencing_token: updated.body.current_revision.fencing_token, provider: { provider: "deepseek", model: "deepseek-v4-flash" } } });
  assert.equal(viewer.status, 403);
});

test("generation lease endpoints bind the trusted worker service identity and workspace", async (t) => {
  const { baseUrl, controlPlane, workspace, secondary } = await fixture(t);
  const calls = [];
  controlPlane.claimTask = async (input) => {
    calls.push(["claim", input]);
    return {
      id: "task-generation", workspaceId: workspace.id, projectId: null, revisionId: "revision-1",
      type: input.taskType, input: { prompt: "synthetic" }, timeoutSeconds: 120,
      createdAt: "2026-07-20T00:00:00.000Z", status: "in_progress",
      leaseOwner: "worker-service", leaseToken: "7", leaseExpiresAt: "2026-07-20T00:01:00.000Z"
    };
  };
  controlPlane.renewTaskLease = async (input) => {
    calls.push(["renew", input]);
    return { leaseToken: input.leaseToken, leaseExpiresAt: "2026-07-20T00:02:00.000Z" };
  };
  controlPlane.completeTaskLease = async (input) => {
    calls.push(["complete", input]);
    return { id: input.taskId, workspaceId: input.workspaceId, type: "generation", status: input.state };
  };

  const claim = await jsonRequest(baseUrl, "/internal/v1/task-leases/claim", {
    method: "POST", token: "worker-token", body: { capability: "generation", lease_seconds: 30 }
  });
  assert.equal(claim.status, 200);
  assert.equal(claim.body.type, "generation");
  assert.deepEqual(calls[0], ["claim", {
    workerId: "worker-service", taskType: "generation", workerScope: true, leaseSeconds: 30
  }]);

  const renderClaim = await jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/claim`, {
    method: "POST", token: "renderer-token", body: { capability: "render", lease_seconds: 30 }
  });
  assert.equal(renderClaim.status, 200);
  assert.equal(calls[1][1].taskType, "render");

  const renewed = await jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/task-generation/renew`, {
    method: "POST", token: "worker-token", body: { lease_token: "7", lease_seconds: 45 }
  });
  assert.equal(renewed.status, 200);
  assert.equal(calls[2][1].workerId, "worker-service");

  const completed = await jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/task-generation/complete`, {
    method: "POST", token: "worker-token", body: { lease_token: "7", state: "succeeded", result: { asset_id: "asset-synthetic" } }
  });
  assert.equal(completed.status, 200);
  assert.equal(calls[3][1].workerId, "worker-service");

  for (const denied of [
    jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/claim`, { method: "POST", token: "owner-token", body: { capability: "generation" } }),
    jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/claim`, { method: "POST", token: "service-admin-token", body: { capability: "generation" } }),
    jsonRequest(baseUrl, `/internal/v1/workspaces/${workspace.id}/task-leases/claim`, { method: "POST", token: "worker-token", body: { capability: "render" } }),
    jsonRequest(baseUrl, `/internal/v1/workspaces/${secondary.id}/task-leases/claim`, { method: "POST", token: "worker-token", body: { capability: "generation" } })
  ]) {
    const response = await denied;
    assert.equal([403, 404].includes(response.status), true);
  }
});

test("an elevated user can idempotently register a workspace worker service", async (t) => {
  const { baseUrl, controlPlane, workspace } = await fixture(t);
  const path = `/internal/v1/workspaces/${workspace.id}/workers/new-worker-service`;
  const registered = await jsonRequest(baseUrl, path, { method: "PUT", token: "owner-token" });
  assert.deepEqual(registered, {
    status: 200,
    body: { workspace_id: workspace.id, subject_id: "new-worker-service", role: "worker" }
  });
  assert.equal(controlPlane.getWorkspaceRole("new-worker-service", workspace.id), "worker");
  assert.equal((await jsonRequest(baseUrl, path, { method: "PUT", token: "viewer-token" })).status, 403);
  assert.equal((await jsonRequest(baseUrl, path, { method: "PUT", token: "service-admin-token" })).status, 403);
});

test("request validation rejects untrusted identity sources and divergent idempotency", async (t) => {
  const { baseUrl } = await fixture(t);
  const create = await jsonRequest(baseUrl, "/v1/workspaces", {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "workspace-create-1",
    body: { name: "Created over HTTP" }
  });
  assert.equal(create.status, 201);
  assert.deepEqual(Object.keys(create.body).sort(), ["created_at", "id", "name"]);

  const repeated = await jsonRequest(baseUrl, "/v1/workspaces", {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "workspace-create-1",
    body: { name: "Created over HTTP" }
  });
  assert.deepEqual(repeated, create);
  const refreshedPrincipal = await jsonRequest(baseUrl, "/v1/principal", { token: "owner-token" });
  assert.equal(refreshedPrincipal.body.memberships.some((entry) => entry.workspace_id === create.body.id && entry.role === "owner"), true);
  assert.equal((await jsonRequest(baseUrl, `/v1/workspaces/${create.body.id}/projects`, { token: "owner-token" })).status, 200);

  const conflict = await jsonRequest(baseUrl, "/v1/workspaces", {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "workspace-create-1",
    body: { name: "Different" }
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");

  for (const attempt of [
    jsonRequest(baseUrl, "/v1/workspaces", { method: "POST", token: "owner-token", body: { name: "Missing key" } }),
    jsonRequest(baseUrl, "/v1/workspaces?user_id=outsider", { method: "POST", token: "owner-token", idempotencyKey: "identity-query", body: { name: "Query" } }),
    jsonRequest(baseUrl, "/v1/workspaces", { method: "POST", token: "owner-token", idempotencyKey: "identity-body-1", body: { name: "Body", actor_id: "outsider" } }),
    jsonRequest(baseUrl, "/v1/workspaces", { method: "POST", token: "owner-token", idempotencyKey: "identity-header", headers: { "X-User-Id": "outsider" }, body: { name: "Header" } })
  ]) {
    const result = await attempt;
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "INVALID_REQUEST");
  }

  const authenticationWins = await jsonRequest(baseUrl, "/v1/workspaces?user_id=outsider", {
    headers: { "X-User-Id": "outsider" }
  });
  assert.equal(authenticationWins.status, 401);
  assert.deepEqual(authenticationWins.body, {
    error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required", retryable: false }
  });

  const serviceSubject = await jsonRequest(baseUrl, "/v1/workspaces", {
    method: "POST", token: "service-token", idempotencyKey: "service-workspace", body: { name: "Denied" }
  });
  assert.equal(serviceSubject.status, 403);
  assert.equal(serviceSubject.body.error.code, "PERMISSION_DENIED");
});

test("all additive BadRequest operations return the published 400 contract", async (t) => {
  const { baseUrl, workspace } = await fixture(t);
  const cases = [
    {
      operationId: "health",
      request: () => jsonRequest(baseUrl, "/healthz", { headers: { "X-User-Id": "untrusted" } })
    },
    {
      operationId: "readiness",
      request: () => jsonRequest(baseUrl, "/readyz?actor_id=untrusted")
    },
    {
      operationId: "getPrincipal",
      request: () => jsonRequest(baseUrl, "/v1/principal?subject_id=untrusted", { token: "owner-token" })
    },
    {
      operationId: "listProjects",
      request: () => jsonRequest(baseUrl, "/v1/workspaces/bad%20workspace/projects", { token: "owner-token" })
    },
    {
      operationId: "listRevisions",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/bad%20project/revisions`, { token: "owner-token" })
    },
    {
      operationId: "listTasks",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks?subject_id=untrusted`, { token: "owner-token" })
    },
    {
      operationId: "cancelTask",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/task_synthetic/cancel`, {
        method: "POST", token: "owner-token", body: { actor_id: "untrusted" }
      })
    },
    {
      operationId: "recordApproval",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
        method: "POST", token: "owner-token", body: { revision_id: "revision_synthetic", render_task_id: "task_synthetic" }
      })
    },
    {
      operationId: "createExport",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, {
        method: "POST",
        token: "owner-token",
        idempotencyKey: "export-invalid1",
        body: { revision_id: "revision_synthetic", render_task_id: "task_synthetic" }
      })
    },
    {
      operationId: "getExportDownload",
      request: () => jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/bad%20export/download`, { token: "owner-token" })
    }
  ];

  for (const entry of cases) {
    const response = await entry.request();
    assert.equal(response.status, 400, `${entry.operationId} status`);
    assert.equal(response.body.error.code, "INVALID_REQUEST", `${entry.operationId} error code`);
  }

  const unauthenticatedMalformed = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks?subject_id=untrusted`, {
    headers: { "X-Actor-Id": "untrusted" }
  });
  assert.deepEqual(unauthenticatedMalformed, {
    status: 401,
    body: { error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required", retryable: false } }
  });
});

test("workspace role matrix and hidden-resource responses prevent enumeration", async (t) => {
  const { baseUrl, controlPlane, workspace, secondary } = await fixture(t);
  const secondaryProject = controlPlane.createProject(OWNER, { workspaceId: secondary.id, name: "Hidden" });

  const viewerRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, { token: "viewer-token" });
  assert.equal(viewerRead.status, 200);

  const viewerWrite = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    method: "POST", token: "viewer-token", idempotencyKey: "viewer-write-01", body: { name: "Denied" }
  });
  assert.deepEqual(viewerWrite.body, { error: { code: "PERMISSION_DENIED", message: "Permission denied", retryable: false } });
  assert.equal(viewerWrite.status, 403);

  const workerRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, { token: "worker-token" });
  assert.equal(workerRead.status, 403);

  const staleElevated = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    method: "POST", token: "stale-owner-token", idempotencyKey: "stale-owner-01", body: { name: "Denied" }
  });
  assert.equal(staleElevated.status, 403);

  const missingMembership = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, { token: "outsider-token" });
  const unknownWorkspace = await jsonRequest(baseUrl, "/v1/workspaces/ws_ghost/projects", { token: "ghost-token" });
  const crossWorkspace = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets`, {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "cross-workspace",
    body: { project_id: secondaryProject.id, kind: "image" }
  });
  const hiddenBody = { error: { code: "RESOURCE_NOT_FOUND", message: "Resource not found", retryable: false } };
  for (const response of [missingMembership, unknownWorkspace, crossWorkspace]) {
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, hiddenBody);
  }

  const hiddenDetails = await Promise.all([
    jsonRequestDetailed(baseUrl, `/v1/workspaces/${workspace.id}/projects/project_unknown/revisions`, { token: "owner-token" }),
    jsonRequestDetailed(baseUrl, `/v1/workspaces/${workspace.id}/tasks/task_unknown/cancel`, { method: "POST", token: "admin-token" }),
    jsonRequestDetailed(baseUrl, `/v1/workspaces/${workspace.id}/exports/export_unknown/download`, { token: "viewer-token" })
  ]);
  for (const response of hiddenDetails) {
    assert.equal(response.status, 404);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(response.body, hiddenBody);
  }
});

test("versioned workflow projects contract DTOs and enforces revision, approval, export, and cancellation conflicts", async (t) => {
  const { baseUrl, controlPlane, workspace } = await fixture(t);
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const project = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    method: "POST", token: "owner-token", idempotencyKey: "project-create-1", body: { name: "Film", description: "Synthetic" }
  });
  assert.equal(project.status, 201);
  assert.equal(project.body.version, 1);

  const oversizedStructure = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "deep-revision-01",
    body: { manifest: nestedObject(18) }
  });
  assert.equal(oversizedStructure.status, 400);
  assert.equal(oversizedStructure.body.error.code, "INVALID_REQUEST");

  const revision = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "revision-create1",
    headers: { "If-Match": '"1"' },
    body: {
      manifest: {
        clips: [],
        user_id: "manifest-author-is-not-a-principal",
        objectKey: "private/revision.json",
        provider_credentials: { token: canary },
        raw_provider_response: { message: canary },
        signed_provider_url: `https://provider.invalid/result?token=${canary}`,
        password: "opaque-password-value",
        api_key: "opaque-api-key-value",
        nested_provider_credentials: { channel: "opaque-channel-secret" },
        headers: { Authorization: "opaque-authorization-value", "Content-Type": "application/json" },
        source_object_key: "private/source-object-key",
        provider_status: "provider-private-status",
        external_job_id: "external-private-job",
        result_url: "https://provider.invalid/private-result",
        signed_url: "https://objects.invalid/private-signed-result"
      }
    }
  });
  assert.equal(revision.status, 201);
  assert.equal(revision.body.version, 1);
  assert.deepEqual(revision.body.manifest, { clips: [], user_id: "manifest-author-is-not-a-principal" });
  assert.doesNotMatch(JSON.stringify(revision.body), new RegExp(canary));

  const stale = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, {
    method: "POST",
    token: "owner-token",
    idempotencyKey: "revision-create2",
    headers: { "If-Match": '"1"' },
    body: { manifest: { clips: ["new"] } }
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "STALE_REVISION");

  const asset = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "asset-create-01",
    body: {
      project_id: project.body.id,
      kind: "video",
      upload_intent: { content_type: "video/mp4", byte_size: 1024 },
      metadata: {
        label: "source",
        object_key: "private/source.mp4",
        raw_provider_response: canary,
        token: "opaque-token-value",
        authorization: "opaque-authorization-value",
        response_headers: { "Content-Type": "video/mp4", "X-Api-Key": "opaque-header-secret" },
        source_object_key: "private/metadata-object-key",
        provider_status: "provider-private-status",
        external_job_id: "external-private-job",
        result_url: "https://provider.invalid/private-result",
        signed_url: "https://objects.invalid/private-signed-result"
      }
    }
  });
  assert.equal(asset.status, 201);
  assert.deepEqual(Object.keys(asset.body).sort(), ["byte_size", "content_type", "created_at", "id", "kind", "metadata", "project_id", "status", "upload", "workspace_id"]);
  assert.equal(asset.body.status, "pending_upload");
  assert.match(asset.body.upload.upload_url, /^https:\/\/objects\.auto-cut\.invalid\/upload\//);
  assert.deepEqual(asset.body.upload.headers, { "Content-Type": "video/mp4" });
  assert.equal("objectKey" in asset.body, false);
  assert.deepEqual(asset.body.metadata, { label: "source" });
  assert.doesNotMatch(JSON.stringify(asset.body), new RegExp(canary));

  const renderTask = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "render-task-001",
    body: { type: "render", project_id: project.body.id, revision_id: revision.body.id, input: { asset_id: asset.body.id } }
  });
  assert.equal(renderTask.status, 202);
  assert.equal(renderTask.body.state, "queued");
  for (const forbidden of ["idempotencyKey", "requestFingerprint", "statusReference", "input", "objectKey", "provider_status"]) {
    assert.equal(forbidden in renderTask.body, false);
  }

  const divergentTask = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "render-task-001",
    body: { type: "generation", project_id: project.body.id, revision_id: revision.body.id }
  });
  assert.equal(divergentTask.status, 409);
  assert.equal(divergentTask.body.error.code, "IDEMPOTENCY_CONFLICT");

  const cancellableTask = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "cancel-task-001",
    body: { type: "generation", project_id: project.body.id, revision_id: revision.body.id }
  });
  const cancelled = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${cancellableTask.body.id}/cancel`, {
    method: "POST", token: "admin-token"
  });
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.body.state, "cancelled");

  const memberCancel = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${renderTask.body.id}/cancel`, {
    method: "POST", token: "member-token"
  });
  assert.equal(memberCancel.status, 403);

  const prematureApproval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
    method: "POST",
    token: "admin-token",
    idempotencyKey: "approval-stale-1",
    body: { revision_id: revision.body.id, render_task_id: renderTask.body.id }
  });
  assert.equal(prematureApproval.status, 409);
  assert.equal(prematureApproval.body.error.code, "STALE_REVISION");

  controlPlane.updateTaskStatus(OWNER, renderTask.body.id, "in_progress", { source: "synthetic-worker" });
  controlPlane.updateTaskStatus(OWNER, renderTask.body.id, "succeeded", { source: "synthetic-worker" });
  const serviceApproval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
    method: "POST", token: "service-admin-token", idempotencyKey: "service-approval-1",
    body: { revision_id: revision.body.id, render_task_id: renderTask.body.id }
  });
  assert.equal(serviceApproval.status, 403);
  assert.equal(serviceApproval.body.error.code, "PERMISSION_DENIED");
  const terminalCancel = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${renderTask.body.id}/cancel`, {
    method: "POST", token: "admin-token"
  });
  assert.equal(terminalCancel.status, 409);
  assert.equal(terminalCancel.body.error.code, "TASK_NOT_CANCELLABLE");

  const approval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
    method: "POST",
    token: "admin-token",
    idempotencyKey: "approval-create1",
    body: { revision_id: revision.body.id, render_task_id: renderTask.body.id }
  });
  assert.equal(approval.status, 201);
  assert.equal(approval.body.state, "approved");

  const otherRender = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "render-task-002",
    body: { type: "render", project_id: project.body.id, revision_id: revision.body.id }
  });
  controlPlane.updateTaskStatus(OWNER, otherRender.body.id, "in_progress", { source: "synthetic-worker" });
  controlPlane.updateTaskStatus(OWNER, otherRender.body.id, "succeeded", { source: "synthetic-worker" });
  controlPlane.tasks.get(otherRender.body.id).result = {
    asset_id: asset.body.id,
    objectKey: "private/result.mp4",
    raw_provider_response: canary,
    message: `token=${canary}`,
    password: "opaque-password-value",
    api_key: "opaque-api-key-value",
    nested_provider_credentials: { token: "opaque-token-value" },
    request_headers: { Authorization: "opaque-authorization-value" },
    source_object_key: "private/task-result-object-key",
    provider_status: "provider-private-status",
    external_job_id: "external-private-job",
    result_url: "https://provider.invalid/private-result",
    signed_url: "https://objects.invalid/private-signed-result"
  };
  controlPlane.tasks.get(otherRender.body.id).error = {
    code: "PROVIDER_UNAVAILABLE",
    message: `token=${canary}`,
    retryable: true,
    details: { stage: "download", provider_status: 503, raw_provider_response: canary }
  };
  const divergentApproval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
    method: "POST",
    token: "admin-token",
    idempotencyKey: "approval-create1",
    body: { revision_id: revision.body.id, render_task_id: otherRender.body.id }
  });
  assert.equal(divergentApproval.status, 409);
  assert.equal(divergentApproval.body.error.code, "IDEMPOTENCY_CONFLICT");
  const mismatchedExport = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "export-mismatch1",
    body: { revision_id: revision.body.id, render_task_id: otherRender.body.id, approval_id: approval.body.id }
  });
  assert.equal(mismatchedExport.status, 409);
  assert.equal(mismatchedExport.body.error.code, "APPROVAL_REQUIRED");

  const exportRecord = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "export-create-1",
    body: { revision_id: revision.body.id, render_task_id: renderTask.body.id, approval_id: approval.body.id, profile: "preview" }
  });
  assert.equal(exportRecord.status, 202);
  assert.equal(exportRecord.body.state, "queued");

  const unavailable = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exportRecord.body.id}/download`, { token: "viewer-token" });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(unavailable.body.error.retryable, true);

  controlPlane.setExportDownload(OWNER, exportRecord.body.id, {
    downloadUrl: "https://objects.auto-cut.invalid/synthetic-export.mp4",
    expiresAt: "2030-01-01T00:00:00.000Z"
  });
  const download = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exportRecord.body.id}/download`, { token: "viewer-token" });
  assert.equal(download.status, 200);
  assert.equal(download.body.download_url, "https://objects.auto-cut.invalid/synthetic-export.mp4");

  const nextRevision = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, {
    method: "POST", token: "member-token", idempotencyKey: "revision-create-2", headers: { "If-Match": '"2"' },
    body: { manifest: { selected_candidate_id: "candidate-next" } }
  });
  assert.equal(nextRevision.status, 201);
  assert.equal(nextRevision.body.version, 2);
  const staleRender = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${renderTask.body.id}`, { token: "viewer-token" });
  assert.equal(staleRender.body.state, "expired");
  assert.equal(staleRender.body.preview_asset_id, undefined);
  const revokedApproval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals/${approval.body.id}`, { token: "viewer-token" });
  assert.equal(revokedApproval.body.state, "revoked");
  const expiredExport = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exportRecord.body.id}`, { token: "viewer-token" });
  assert.equal(expiredExport.body.state, "expired");
  const staleDownload = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exportRecord.body.id}/download`, { token: "viewer-token" });
  assert.equal(staleDownload.status, 409);
  assert.equal(staleDownload.body.error.code, "APPROVAL_REQUIRED");
  const staleExport = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, {
    method: "POST", token: "member-token", idempotencyKey: "stale-export-after-revision",
    body: { revision_id: revision.body.id, render_task_id: renderTask.body.id, approval_id: approval.body.id }
  });
  assert.equal(staleExport.status, 409);
  assert.equal(staleExport.body.error.code, "APPROVAL_REQUIRED");

  const projects = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, { token: "viewer-token" });
  const revisions = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, { token: "viewer-token" });
  const tasks = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, { token: "viewer-token" });
  assert.deepEqual([projects.body.items.length, revisions.body.items.length, tasks.body.items.length], [1, 2, 3]);
  assert.deepEqual([projects.body.next_cursor, revisions.body.next_cursor, tasks.body.next_cursor], [null, null, null]);
  const projectedTask = tasks.body.items.find((item) => item.id === otherRender.body.id);
  assert.deepEqual(projectedTask.result, { asset_id: asset.body.id, message: "token=[REDACTED]" });
  assert.deepEqual(projectedTask.error, {
    code: "PROVIDER_UNAVAILABLE",
    message: "token=[REDACTED]",
    retryable: true,
    details: { stage: "download", provider_status: 503 }
  });
  assert.doesNotMatch(JSON.stringify(projectedTask), new RegExp(canary));
  for (const opaqueSecret of [
    "opaque-password-value",
    "opaque-api-key-value",
    "opaque-channel-secret",
    "opaque-token-value",
    "opaque-authorization-value",
    "opaque-header-secret"
  ]) {
    assert.doesNotMatch(JSON.stringify({ revision: revision.body, asset: asset.body, task: projectedTask }), new RegExp(opaqueSecret));
  }
});

test("web runtime routes expose synthetic upload, media, retry, and reload projections without private storage data", async (t) => {
  const { baseUrl, controlPlane, workspace } = await fixture(t);
  const workspaceRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}`, { token: "viewer-token" });
  assert.equal(workspaceRead.status, 200);
  assert.equal(workspaceRead.body.id, workspace.id);

  const project = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    method: "POST", token: "member-token", idempotencyKey: "web-project-0001", body: { name: "Web synthetic" }
  });
  const revision = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects/${project.body.id}/revisions`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "web-revision-001",
    body: {
      manifest: {
        projection: {
          scenes: [{ id: "scene-1", purpose: "hook", duration: "3s", visual: "shop", narration: "hello" }],
          candidates: [{ id: "candidate-1", name: "A", summary: "vertical", duration: "15s", mood: "bright" }],
          selected_candidate_id: "candidate-1"
        }
      }
    }
  });
  assert.deepEqual(revision.body.projection, {
    scenes: [{ id: "scene-1", purpose: "hook", duration: "3s", visual: "shop", narration: "hello" }],
    candidates: [{ id: "candidate-1", name: "A", summary: "vertical", duration: "15s", mood: "bright" }],
    selected_candidate_id: "candidate-1",
    render_task_id: null
  });

  const pending = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "web-asset-00001",
    body: {
      project_id: project.body.id,
      kind: "video",
      upload_intent: { content_type: "video/mp4", byte_size: 4096 },
      metadata: { media: { width: 720, height: 1280, duration_ms: 15000, captions: [{ language: "zh-CN", kind: "subtitles", label: "简体中文" }] } }
    }
  });
  assert.equal(pending.body.status, "pending_upload");
  assert.equal(pending.body.upload.method, "PUT");
  assert.match(pending.body.upload.upload_url, /^https:\/\/objects\.auto-cut\.invalid\//);
  assert.equal(JSON.stringify(pending.body).includes("object_key"), false);

  const completed = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets/${pending.body.id}/upload/complete`, {
    method: "POST",
    token: "member-token",
    idempotencyKey: "web-complete-001",
    body: { etag: "synthetic-etag", content_type: "video/mp4", byte_size: 4096 }
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.status, "ready");
  assert.equal("upload" in completed.body, false);
  assert.deepEqual(completed.body.media.dimensions, { width: 720, height: 1280 });
  assert.match(completed.body.media.preview_url, /^https:\/\/objects\.auto-cut\.invalid\/preview\//);
  assert.match(completed.body.media.captions[0].url, /^https:\/\/objects\.auto-cut\.invalid\/captions\//);

  const assetList = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets`, { token: "viewer-token" });
  const assetRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets/${pending.body.id}`, { token: "viewer-token" });
  assert.equal(assetList.body.items.length, 1);
  assert.deepEqual(assetRead.body, completed.body);

  const abortable = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets`, {
    method: "POST", token: "member-token", idempotencyKey: "web-asset-00002",
    body: { project_id: project.body.id, kind: "image", upload_intent: { content_type: "image/jpeg", byte_size: 12 } }
  });
  const aborted = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/assets/${abortable.body.id}/upload/abort`, {
    method: "POST", token: "member-token", idempotencyKey: "web-abort-00001"
  });
  assert.equal(aborted.body.status, "aborted");

  const render = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST", token: "member-token", idempotencyKey: "web-render-0001",
    body: { type: "render", project_id: project.body.id, revision_id: revision.body.id }
  });
  controlPlane.setTaskProjection(OWNER, render.body.id, {
    progress: { stageId: "compose", percent: 45, message: "Composing" },
    stages: [{ id: "compose", label: "Compose", state: "active", percent: 45 }],
    mediaAssetId: pending.body.id,
    previewAssetId: pending.body.id
  });
  const renderRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${render.body.id}`, { token: "viewer-token" });
  assert.deepEqual(renderRead.body.progress, { stage_id: "compose", percent: 45, message: "Composing" });
  assert.equal(renderRead.body.preview_asset_id, pending.body.id);

  const failed = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks`, {
    method: "POST", token: "member-token", idempotencyKey: "web-failed-0001",
    body: { type: "generation", project_id: project.body.id, revision_id: revision.body.id }
  });
  controlPlane.updateTaskStatus(OWNER, failed.body.id, "in_progress", { source: "synthetic-worker" });
  controlPlane.updateTaskStatus(OWNER, failed.body.id, "failed", { source: "synthetic-worker" });
  const retried = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/tasks/${failed.body.id}/retry`, {
    method: "POST", token: "member-token", idempotencyKey: "web-retry-00001"
  });
  assert.equal(retried.status, 202);
  assert.equal(retried.body.parent_task_id, failed.body.id);
  assert.equal(retried.body.attempt, 2);

  controlPlane.updateTaskStatus(OWNER, render.body.id, "in_progress", { source: "synthetic-worker" });
  controlPlane.updateTaskStatus(OWNER, render.body.id, "succeeded", { source: "synthetic-worker" });
  const approval = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, {
    method: "POST", token: "admin-token", idempotencyKey: "web-approval-01",
    body: { revision_id: revision.body.id, render_task_id: render.body.id }
  });
  const approvalList = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals`, { token: "viewer-token" });
  const approvalRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/approvals/${approval.body.id}`, { token: "viewer-token" });
  assert.equal(approvalList.body.items.length, 1);
  assert.deepEqual(approvalRead.body, approval.body);

  const exported = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, {
    method: "POST", token: "member-token", idempotencyKey: "web-export-0001",
    body: { revision_id: revision.body.id, render_task_id: render.body.id, approval_id: approval.body.id, profile: "vertical" }
  });
  const exportList = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports`, { token: "viewer-token" });
  const exportRead = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exported.body.id}`, { token: "viewer-token" });
  const exportStatus = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.id}/exports/${exported.body.id}/status`, { token: "viewer-token" });
  assert.equal(exportList.body.items.length, 1);
  assert.deepEqual(exportRead.body, exported.body);
  assert.deepEqual(exportStatus.body, exported.body);
});

test("graceful stop marks readiness not-ready, drains active requests, and enforces a bound", async () => {
  let release;
  let verifierEntered;
  const entered = new Promise((resolve) => { verifierEntered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createHttpService({
    port: 0,
    shutdownTimeoutMs: 500,
    verifyBearer: async () => {
      verifierEntered();
      await gate;
      return principal("slow-user", []);
    }
  });
  const address = await service.start();
  const request = jsonRequest(`http://127.0.0.1:${address.port}`, "/v1/principal", { token: "slow-token" });
  await entered;
  let stopped = false;
  const firstStop = service.stop();
  const secondStop = service.stop();
  assert.strictEqual(secondStop, firstStop);
  const stopping = firstStop.then(() => { stopped = true; });
  assert.equal(service.readiness().status, "not_ready");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false);
  release();
  assert.equal((await request).status, 200);
  await stopping;
  assert.equal(stopped, true);

  let blockedEntered;
  const blocked = new Promise((resolve) => { blockedEntered = resolve; });
  const bounded = createHttpService({
    port: 0,
    verifyBearer: async () => {
      blockedEntered();
      return new Promise(() => {});
    }
  });
  const boundedAddress = await bounded.start();
  const hangingRequest = jsonRequest(`http://127.0.0.1:${boundedAddress.port}`, "/v1/principal", { token: "blocked-token" });
  await blocked;
  const startedAt = Date.now();
  await bounded.stop({ timeoutMs: 25 });
  assert.ok(Date.now() - startedAt < 500);
  await assert.rejects(hangingRequest);
});

test("HTTP parsing limits and unexpected failures stay bounded and sanitized", async (t) => {
  const { baseUrl, workspace } = await fixture(t);

  const invalidRequests = [
    rawRequest(baseUrl, "/v1/workspaces", {
      method: "POST",
      headers: { Authorization: "Bearer owner-token", "Idempotency-Key": "non-json-body", "Content-Type": "text/plain" },
      body: "not-json"
    }),
    rawRequest(baseUrl, "/v1/workspaces", {
      method: "POST",
      headers: { Authorization: "Bearer owner-token", "Idempotency-Key": "broken-json-1", "Content-Type": "application/json" },
      body: "{"
    }),
    jsonRequest(baseUrl, `/v1/workspaces/${"x".repeat(129)}/projects`, { token: "owner-token" }),
    jsonRequest(baseUrl, `/v1/workspaces/bad%20id/projects`, { token: "owner-token" })
  ];
  for (const pending of invalidRequests) {
    const response = await pending;
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, "INVALID_REQUEST");
  }

  const oversized = await rawRequest(baseUrl, "/v1/workspaces", {
    method: "POST",
    headers: { Authorization: "Bearer owner-token", "Idempotency-Key": "oversized-body1", "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(1024 * 1024) })
  });
  assert.equal(oversized.status, 400);
  assert.equal(oversized.body.error.code, "INVALID_REQUEST");

  const duplicateAuthorization = await rawRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    headers: { Authorization: ["Bearer owner-token", "Bearer outsider-token"] }
  });
  assert.equal(duplicateAuthorization.status, 401);
  assert.equal(duplicateAuthorization.body.error.code, "AUTHENTICATION_REQUIRED");

  const longAuthorization = await rawRequest(baseUrl, `/v1/workspaces/${workspace.id}/projects`, {
    headers: { Authorization: `Bearer ${"a".repeat(5000)}` }
  });
  assert.equal(longAuthorization.status, 401);
  assert.equal(longAuthorization.body.error.code, "AUTHENTICATION_REQUIRED");

  const canary = ["SENSITIVE_", "CANARY"].join("");
  const failingControlPlane = new ControlPlane();
  const failingWorkspace = failingControlPlane.createWorkspace(OWNER, { name: "Failure" });
  failingControlPlane.listProjects = () => { throw new Error(`token=${canary}`); };
  const failingService = createHttpService({
    controlPlane: failingControlPlane,
    port: 0,
    verifyBearer: async () => principal("owner", [membership(failingWorkspace.id, "owner")])
  });
  const address = await failingService.start();
  t.after(() => failingService.stop());
  const failure = await jsonRequest(`http://127.0.0.1:${address.port}`, `/v1/workspaces/${failingWorkspace.id}/projects`, { token: "failure-token" });
  assert.deepEqual(failure, {
    status: 500,
    body: { error: { code: "INTERNAL_ERROR", message: "Unexpected component failure", retryable: false } }
  });
  assert.doesNotMatch(JSON.stringify(failure), new RegExp(canary));

  const hostile = new Proxy({}, {
    getPrototypeOf() { throw new Error("hostile prototype"); },
    getOwnPropertyDescriptors() { throw new Error("hostile descriptors"); }
  });
  failingControlPlane.listProjects = () => { throw hostile; };
  const hostileFailure = await jsonRequest(`http://127.0.0.1:${address.port}`, `/v1/workspaces/${failingWorkspace.id}/projects`, { token: "failure-token" });
  assert.deepEqual(hostileFailure, {
    status: 500,
    body: { error: { code: "INTERNAL_ERROR", message: "Unexpected component failure", retryable: false } }
  });
  assert.deepEqual(await jsonRequest(`http://127.0.0.1:${address.port}`, "/healthz"), { status: 200, body: { status: "ok" } });
});

test("standalone runtime handles repeated SIGTERM and exits cleanly", async () => {
  const child = fork(new URL("../src/server.js", import.meta.url), [], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      SHUTDOWN_TIMEOUT_MS: "500",
      CONTROL_PLANE_REPOSITORY: "memory"
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  try {
    const [message] = await withTimeout(once(child, "message"), 2_000);
    assert.equal(message.type, "ready");
    const baseUrl = `http://127.0.0.1:${message.address.port}`;
    assert.equal((await jsonRequest(baseUrl, "/readyz")).status, 200);
    assert.equal(child.kill("SIGTERM"), true);
    child.kill("SIGTERM");
    const [code, signal] = await withTimeout(once(child, "exit"), 2_000);
    assert.equal(code, 0);
    assert.equal(signal, null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function principal(subjectId, memberships, subjectType = "user") {
  return { subject_id: subjectId, subject_type: subjectType, memberships };
}

function membership(workspaceId, role) {
  return { workspace_id: workspaceId, role };
}

function nestedObject(depth) {
  let value = { leaf: true };
  for (let index = 0; index < depth; index += 1) value = { nested: value };
  return value;
}

async function jsonRequest(baseUrl, path, { method = "GET", token, idempotencyKey, headers = {}, body } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  if (idempotencyKey) requestHeaders["Idempotency-Key"] = idempotencyKey;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function jsonRequestDetailed(baseUrl, path, options) {
  const result = await rawRequest(baseUrl, path, {
    method: options?.method,
    headers: {
      ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options?.headers ?? {})
    },
    body: options?.body === undefined ? undefined : JSON.stringify(options.body)
  });
  return result;
}

function rawRequest(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const request = nodeRequest(url, { method, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        try {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
    if (body !== undefined) request.end(body);
    else request.end();
  });
}

function withTimeout(promise, milliseconds) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out")), milliseconds);
      timer.unref?.();
    })
  ]);
}
