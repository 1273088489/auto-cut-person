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
  assert.throws(() => cp.updateTaskStatus(member, task.id, "running"), UnauthorizedError);
  cp.updateTaskStatus(owner, task.id, "running", { source: "internal-worker" });
  cp.updateTaskStatus(owner, task.id, "failed", { source: "internal-worker" });
  const retry = cp.updateTaskStatus(owner, task.id, "queued", { source: "control-plane" });
  assert.equal(retry.retryCount, 1);
  cp.updateTaskStatus(owner, task.id, "running");
  cp.updateTaskStatus(owner, task.id, "failed");
  assert.throws(() => cp.updateTaskStatus(owner, task.id, "queued"), ConflictError);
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
