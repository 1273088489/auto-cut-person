import assert from "node:assert/strict";
import test from "node:test";
import { ConflictError, ControlPlane, ValidationError } from "../../control-plane/src/index.js";
import { failureScenario, report, scenario } from "./evidence.js";

function setup() {
  const plane = new ControlPlane({ idFactory: (() => { let id = 0; return () => `e2e-${++id}`; })(), clock: () => "2026-01-15T00:00:00.000Z" });
  const actor = { userId: "user-e2e" };
  const workspace = plane.createWorkspace(actor, { id: "ws-e2e", name: "E2E workspace" });
  const project = plane.createProject(actor, { workspaceId: workspace.id, name: "Replay project" });
  return { plane, actor, workspace, project };
}

test("task recovery preserves idempotency and bounded retry state", () => {
  const { plane, actor, workspace, project } = setup();
  const input = { prompt: "synthetic", fixture: "provider-timeout" };
  const first = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input });
  const duplicate = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input });
  const context = (expected, actual) => JSON.stringify(failureScenario("components/control-plane", "task recovery + idempotency", expected, actual));
  assert.equal(duplicate.id, first.id, context("duplicate returns original task", { first: first.id, duplicate: duplicate.id }));
  assert.throws(() => plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input: { ...input, prompt: "different" } }), ConflictError, context("divergent input conflicts", "accepted"));
  plane.updateTaskStatus(actor, first.id, "running", { source: "recovery-fixture" });
  plane.updateTaskStatus(actor, first.id, "failed", { source: "provider-replay" });
  const retried = plane.updateTaskStatus(actor, first.id, "queued", { source: "bounded-retry" });
  assert.equal(retried.retryCount, 1, context("one bounded retry", retried));
  assert.equal(retried.status, "queued", context("failed task requeued", retried));
  plane.updateTaskStatus(actor, first.id, "running", { source: "second-attempt" });
  plane.updateTaskStatus(actor, first.id, "failed", { source: "second-failure" });
  assert.throws(() => plane.updateTaskStatus(actor, first.id, "queued"), ConflictError, context("retry limit rejects second requeue", "accepted"));
  const recovered = new ControlPlane({ idFactory: () => "recovered", clock: () => "2026-01-15T00:00:01.000Z" });
  for (const key of ["workspaces", "memberships", "projects", "assets", "templates", "tasks", "taskKeys", "auditRecords", "usageReferences"]) recovered[key] = plane[key];
  assert.equal(recovered.getTask(actor, first.id).retryCount, 1, context("reused store retains retry count", recovered.getTask(actor, first.id)));
  report(scenario("components/control-plane", "task recovery + idempotency", "state survives durable restart", recovered.getTask(actor, first.id), "coverage_gap"));
});

test("known control-plane state mismatch is explicit, not a false pass", () => {
  const { plane, actor, workspace, project } = setup();
  const task = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-state-diff", input: {} });
  assert.throws(() => plane.updateTaskStatus(actor, task.id, "in_progress", { source: "contracts-v1" }), ValidationError, JSON.stringify(failureScenario("components/control-plane", "task state contract", "known running/in_progress drift remains explicit", "in_progress was accepted without updating this regression")));
  report(scenario("components/control-plane", "task state contract", "in_progress accepted per contracts v1", "running-only control-plane rejected in_progress", "contract_drift"));
});
