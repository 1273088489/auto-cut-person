import assert from "node:assert/strict";
import test from "node:test";
import { ConflictError, ControlPlane } from "../../control-plane/src/index.js";
import { failureScenario, report, scenario } from "./evidence.js";

function setup() {
  const plane = new ControlPlane({ idFactory: (() => { let id = 0; return () => `e2e-${++id}`; })(), clock: () => "2026-01-15T00:00:00.000Z" });
  const actor = { userId: "user-e2e" };
  const workspace = plane.createWorkspace(actor, { id: "ws-e2e", name: "E2E workspace" });
  const project = plane.createProject(actor, { workspaceId: workspace.id, name: "Replay project" });
  return { plane, actor, workspace, project };
}

test("task recovery preserves idempotency and terminal state", () => {
  const { plane, actor, workspace, project } = setup();
  const input = { prompt: "synthetic", fixture: "provider-timeout" };
  const first = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input });
  const duplicate = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input });
  const context = (expected, actual) => JSON.stringify(failureScenario("components/control-plane", "task recovery + idempotency", expected, actual));
  assert.equal(duplicate.id, first.id, context("duplicate returns original task", { first: first.id, duplicate: duplicate.id }));
  assert.throws(() => plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-recovery-001", maxRetries: 1, input: { ...input, prompt: "different" } }), ConflictError, context("divergent input conflicts", "accepted"));
  plane.updateTaskStatus(actor, first.id, "in_progress", { source: "recovery-fixture" });
  plane.updateTaskStatus(actor, first.id, "failed", { source: "provider-replay" });
  assert.throws(() => plane.updateTaskStatus(actor, first.id, "queued", { source: "bounded-retry" }), ConflictError, context("failed is terminal", "requeued"));
  const recovered = new ControlPlane({ idFactory: () => "recovered", clock: () => "2026-01-15T00:00:01.000Z" });
  for (const key of ["workspaces", "memberships", "projects", "assets", "templates", "tasks", "taskKeys", "auditRecords", "usageReferences"]) recovered[key] = plane[key];
  assert.equal(recovered.getTask(actor, first.id).retryCount, 0, context("reused store retains terminal attempt count", recovered.getTask(actor, first.id)));
  report(scenario("components/control-plane", "task recovery + idempotency", "state survives durable restart", recovered.getTask(actor, first.id), "coverage_gap"));
});

test("control-plane accepts the canonical in_progress state", () => {
  const { plane, actor, workspace, project } = setup();
  const task = plane.createTask(actor, { workspaceId: workspace.id, projectId: project.id, type: "video", idempotencyKey: "idem-state-diff", input: {} });
  const updated = plane.updateTaskStatus(actor, task.id, "in_progress", { source: "contracts-v1" });
  assert.equal(updated.status, "in_progress");
  report(scenario("components/control-plane", "task state contract", "in_progress accepted per contracts v1", updated, "passed"));
});
