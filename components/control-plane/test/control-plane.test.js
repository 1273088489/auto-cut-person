import { test } from "node:test";
import assert from "node:assert/strict";
import { ControlPlane, ConflictError, UnauthorizedError, ValidationError } from "../src/index.js";

const setup = () => {
  const cp = new ControlPlane({ idFactory: (() => { let n = 0; return () => `id-${++n}`; })() });
  const owner = { userId: "owner" };
  const member = { userId: "member" };
  const outsider = { userId: "outsider" };
  const workspace = cp.createWorkspace(owner, { name: "Demo" });
  cp.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: member.userId });
  return { cp, owner, member, outsider, workspace };
};

test("workspace authorization gates project, asset, and task reads", () => {
  const { cp, owner, outsider, workspace } = setup();
  assert.equal(cp.getWorkspace(owner, workspace.id).id, workspace.id);
  assert.throws(() => cp.getWorkspace(outsider, workspace.id), UnauthorizedError);
  const project = cp.createProject(owner, { workspaceId: workspace.id, name: "P" });
  const asset = cp.createAsset(owner, { workspaceId: workspace.id, projectId: project.id, kind: "image", objectKey: "private/a" });
  const task = cp.createTask(owner, { workspaceId: workspace.id, projectId: project.id, type: "render", idempotencyKey: "render-1" });
  assert.throws(() => cp.getProject(outsider, project.id), UnauthorizedError);
  assert.throws(() => cp.getAsset(outsider, asset.id), UnauthorizedError);
  assert.throws(() => cp.getTask(outsider, task.id), UnauthorizedError);
});

test("task idempotency returns the original task and rejects divergent input", () => {
  const { cp, owner, workspace } = setup();
  const input = { projectId: null, workspaceId: workspace.id, type: "generate", idempotencyKey: "same" };
  const first = cp.createTask(owner, input);
  const second = cp.createTask(owner, input);
  assert.equal(second.id, first.id);
  assert.throws(() => cp.createTask(owner, { ...input, type: "different" }), ConflictError);
});

test("task transitions enforce normalized state and bounded retries", () => {
  const { cp, owner, member, workspace } = setup();
  const task = cp.createTask(owner, { workspaceId: workspace.id, type: "render", idempotencyKey: "retry", maxRetries: 1 });
  assert.throws(() => cp.updateTaskStatus(member, task.id, "in_progress"), UnauthorizedError);
  cp.updateTaskStatus(owner, task.id, "in_progress", { source: "internal-worker" });
  cp.updateTaskStatus(owner, task.id, "failed", { source: "internal-worker" });
  assert.throws(() => cp.updateTaskStatus(owner, task.id, "queued", { source: "control-plane" }), ConflictError);
  assert.equal(cp.getTask(owner, task.id).status, "failed");
});

test("optional task associations reject blank identifiers", () => {
  const { cp, owner, workspace } = setup();
  assert.throws(() => cp.createTask(owner, {
    workspaceId: workspace.id,
    projectId: "",
    type: "render",
    idempotencyKey: "blank-project"
  }), ValidationError);
});

test("audit and usage references remain workspace scoped", () => {
  const { cp, owner, member, outsider, workspace } = setup();
  const task = cp.createTask(owner, { workspaceId: workspace.id, type: "render", idempotencyKey: "usage" });
  cp.recordUsageReference(owner, { workspaceId: workspace.id, taskId: task.id, units: 1, reference: "internal-estimate" });
  assert.equal(cp.listUsageReferences(member, workspace.id).length, 1);
  assert.equal(cp.listAuditRecords(member, workspace.id).length > 0, true);
  assert.throws(() => cp.listAuditRecords(outsider, workspace.id), UnauthorizedError);
});

test("task API and audit boundaries sanitize nested error diagnostics", () => {
  const { cp, owner, workspace } = setup();
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const task = cp.createTask(owner, { workspaceId: workspace.id, type: "render", idempotencyKey: "sanitized" });
  const updated = cp.updateTaskStatus(owner, task.id, "in_progress", {
    source: "internal-worker",
    detail: {
      message: "token=" + canary,
      password: canary,
      headers: {
        Authorization: "Bearer " + canary,
        "Content-Type": "application/json",
        "X-Correlation-Id": "correlation-fixture-001"
      },
      nested: [{ access_token: canary }]
    }
  });
  assert.doesNotMatch(JSON.stringify(updated), new RegExp(canary));
  assert.deepEqual(updated.statusReference.detail, { message: "token=[REDACTED]" });

  const apiTask = cp.getTask(owner, task.id);
  const audit = cp.listAuditRecords(owner, workspace.id);
  assert.doesNotMatch(JSON.stringify({ apiTask, audit }), new RegExp(canary));
  assert.deepEqual(audit.at(-1).metadata.detail, { message: "token=[REDACTED]" });
  for (const value of [apiTask.statusReference.detail, audit.at(-1).metadata.detail]) {
    assert.equal(Object.hasOwn(value, "raw"), false);
    assert.equal(Object.hasOwn(value, "nested"), false);
    assert.equal(Object.hasOwn(value, "headers"), false);
    assert.equal(Object.hasOwn(value, "password"), false);
  }
});

test("control-plane API errors project to the public error allowlist", () => {
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const error = new ValidationError("password=" + canary);
  assert.deepEqual(error.toContract(), {
    code: "INVALID_REQUEST",
    message: "password=[REDACTED]",
    retryable: false
  });
});

test("audit listing preserves count and order beyond sanitizer collection limits", () => {
  const { cp, owner, workspace } = setup();
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const expectedIds = [];
  for (let index = 0; index < 300; index += 1) {
    const entityId = `probe-${String(index).padStart(3, "0")}`;
    expectedIds.push(entityId);
    cp._record(owner, workspace.id, "security.probe", "probe", entityId, {
      message: index === 299 ? "token=" + canary : `safe-${index}`
    });
  }
  const records = cp.listAuditRecords(owner, workspace.id);
  const probes = records.filter((record) => record.action === "security.probe");
  assert.equal(probes.length, 300);
  assert.deepEqual(probes.map((record) => record.entityId), expectedIds);
  assert.equal(probes.at(-1).metadata.message, "token=[REDACTED]");
  assert.doesNotMatch(JSON.stringify(probes), new RegExp(canary));
});

test("synthetic upload and preview URLs refresh after expiry", () => {
  let now = "2026-07-19T00:00:00.000Z";
  let sequence = 0;
  const cp = new ControlPlane({ clock: () => now, idFactory: () => `refresh-${++sequence}` });
  const owner = { userId: "owner" };
  const workspace = cp.createWorkspace(owner, { name: "Refresh" });
  const project = cp.createProject(owner, { workspaceId: workspace.id, name: "P" });
  const pending = cp.createAsset(owner, {
    workspaceId: workspace.id,
    projectId: project.id,
    kind: "video",
    uploadIntent: { contentType: "video/mp4", byteSize: 1024 },
    metadata: { media: { captions: [{ language: "x", label: "Synthetic" }] } },
    idempotencyKey: "refresh-asset-0001"
  });
  assert.equal(cp.getAsset(owner, pending.id).upload.uploadUrl, pending.upload.uploadUrl);

  now = "2026-07-19T02:00:00.000Z";
  const refreshedUpload = cp.getAsset(owner, pending.id);
  assert.notEqual(refreshedUpload.upload.uploadUrl, pending.upload.uploadUrl);
  const completed = cp.completeAssetUpload(owner, workspace.id, pending.id, {
    idempotencyKey: "refresh-complete-001"
  });
  assert.equal(completed.media.captions[0].language, "zh-CN");

  now = "2026-07-19T04:00:00.000Z";
  const refreshedPreview = cp.getAsset(owner, pending.id);
  assert.notEqual(refreshedPreview.media.previewUrl, completed.media.previewUrl);
});
