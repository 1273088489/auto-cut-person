import { test } from "node:test";
import assert from "node:assert/strict";
import { ControlPlane, ConflictError, StaleRevisionError, UnauthorizedError, ValidationError } from "../src/index.js";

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

test("new revisions atomically invalidate prior render approvals and exports", () => {
  const { cp, owner, workspace } = setup();
  cp.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "reviewer", role: "admin" });
  const reviewer = { userId: "reviewer" };
  const project = cp.createProject(owner, { workspaceId: workspace.id, name: "Revision gate" });
  const firstRevision = cp.createRevision(owner, {
    workspaceId: workspace.id, projectId: project.id, expectedVersion: 1,
    manifest: { selected_candidate_id: "candidate-a" }, idempotencyKey: "revision-gate-1"
  });
  const render = cp.createTask(owner, {
    workspaceId: workspace.id, projectId: project.id, revisionId: firstRevision.id,
    type: "render", idempotencyKey: "revision-render-1"
  });
  cp.updateTaskStatus(owner, render.id, "in_progress");
  cp.updateTaskStatus(owner, render.id, "succeeded");
  const approval = cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    decision: "approved", idempotencyKey: "revision-approval-1"
  });
  assert.equal(approval.decidedBySubjectId, reviewer.userId);
  assert.throws(() => cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    decision: "rejected", idempotencyKey: "revision-approval-2"
  }), ConflictError);
  const exported = cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    approvalId: approval.id, idempotencyKey: "revision-export-1"
  });
  cp.setExportDownload(owner, exported.id, {
    downloadUrl: "https://objects.invalid/revision-export", expiresAt: "2030-01-01T00:00:00.000Z"
  });

  const otherProject = cp.createProject(owner, { workspaceId: workspace.id, name: "Unrelated project" });
  const otherRevision = cp.createRevision(owner, {
    workspaceId: workspace.id, projectId: otherProject.id, manifest: {}, idempotencyKey: "other-revision"
  });
  const otherRender = cp.createTask(owner, {
    workspaceId: workspace.id, revisionId: otherRevision.id, type: "render", idempotencyKey: "other-render"
  });
  cp.updateTaskStatus(owner, otherRender.id, "in_progress");
  cp.updateTaskStatus(owner, otherRender.id, "succeeded");
  const otherApproval = cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: otherRevision.id, renderTaskId: otherRender.id,
    idempotencyKey: "other-approval"
  });
  const otherExport = cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: otherRevision.id, renderTaskId: otherRender.id,
    approvalId: otherApproval.id, idempotencyKey: "other-export"
  });

  const secondRevision = cp.createRevision(owner, {
    workspaceId: workspace.id, projectId: project.id, expectedVersion: 2,
    manifest: { selected_candidate_id: "candidate-b" }, idempotencyKey: "revision-gate-2"
  });
  assert.equal(cp.getTask(owner, render.id).status, "expired");
  assert.equal(cp.getTask(owner, render.id).previewAssetId, null);
  assert.equal(cp.getApproval(owner, workspace.id, approval.id).state, "revoked");
  assert.equal(cp.getExport(owner, workspace.id, exported.id).state, "expired");
  assert.equal(cp.getTask(owner, otherRender.id).status, "succeeded");
  assert.equal(cp.getApproval(owner, workspace.id, otherApproval.id).state, "approved");
  assert.equal(cp.getExport(owner, workspace.id, otherExport.id).state, "queued");
  assert.throws(() => cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    decision: "approved", idempotencyKey: "revision-approval-1"
  }), ConflictError);
  assert.throws(() => cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    approvalId: approval.id, idempotencyKey: "revision-export-1"
  }), ConflictError);
  assert.throws(() => cp.createTask(owner, {
    workspaceId: workspace.id, revisionId: firstRevision.id, type: "render", idempotencyKey: "stale-render"
  }), ConflictError);
  assert.throws(() => cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: firstRevision.id, renderTaskId: render.id,
    approvalId: approval.id, idempotencyKey: "stale-export"
  }), ConflictError);
  assert.equal(secondRevision.version, 2);
  const actions = cp.listAuditRecords(owner, workspace.id).map((record) => record.action);
  for (const action of ["task.expired", "approval.revoked", "export.expired"]) assert.ok(actions.includes(action));
});

test("export gate rejects rejected decisions and demoted approvers", () => {
  const { cp, owner, workspace } = setup();
  cp.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "reviewer", role: "admin" });
  const reviewer = { userId: "reviewer" };
  const project = cp.createProject(owner, { workspaceId: workspace.id, name: "Approval subject" });
  const revision = cp.createRevision(owner, {
    workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "subject-revision"
  });
  const render = cp.createTask(owner, {
    workspaceId: workspace.id, revisionId: revision.id, type: "render", idempotencyKey: "subject-render"
  });
  cp.updateTaskStatus(owner, render.id, "in_progress");
  cp.updateTaskStatus(owner, render.id, "succeeded");
  const rejected = cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
    decision: "rejected", idempotencyKey: "subject-rejected"
  });
  assert.throws(() => cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
    approvalId: rejected.id, idempotencyKey: "subject-rejected-export"
  }), ConflictError);

  rejected.state = "revoked";
  cp.approvals.get(rejected.id).state = "revoked";
  const approved = cp.recordApproval(reviewer, {
    workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
    decision: "approved", idempotencyKey: "subject-approved"
  });
  cp.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: reviewer.userId, role: "member" });
  assert.throws(() => cp.createExport(owner, {
    workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
    approvalId: approved.id, idempotencyKey: "subject-demoted-export"
  }), ConflictError);
});

test("project generation fences brief updates and queues only current workspace tasks", () => {
  const { cp: controlPlane, owner, workspace } = setup();
  const project = controlPlane.createProject(owner, { workspaceId: workspace.id, name: "Brief" });
  const first = controlPlane.createRevision(owner, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "generation-revision-001" });
  const brief = { industry: { value: "custom", customLabel: "retail" }, creativePurpose: { value: "promotion" }, targetAudience: "customers", primaryMessage: "Synthetic message" };
  const updated = controlPlane.updateProject(owner, { workspaceId: workspace.id, projectId: project.id, description: "User source", brief, expectedVersion: 2, idempotencyKey: "generation-update-001" });
  assert.equal(updated.currentRevision.revisionVersion, 2);
  assert.equal(updated.currentRevision.fencingToken, 3);
  assert.deepEqual(updated.brief, brief);
  assert.throws(() => controlPlane.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "storyboard_generation", revisionId: first.id, revisionVersion: 1, fencingToken: 2, provider: { provider: "deepseek", model: "deepseek-v4-flash" }, idempotencyKey: "generation-stale-001" }), StaleRevisionError);
  const storyboard = controlPlane.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "storyboard_generation", revisionId: updated.currentRevision.revisionId, revisionVersion: 2, fencingToken: 3, provider: { provider: "deepseek", model: "deepseek-v4-flash" }, idempotencyKey: "generation-storyboard-001" });
  assert.equal(storyboard.operation, "storyboard_generation");
  assert.throws(() => controlPlane.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "candidate_generation", revisionId: updated.currentRevision.revisionId, revisionVersion: 2, fencingToken: 3, provider: { provider: "agnes", model: "agnes-video-v2.0" }, storyboardTaskId: storyboard.id, directionIndex: 0, idempotencyKey: "generation-candidate-001" }), ValidationError);
  assert.equal(controlPlane.listGenerationCapabilities(owner, workspace.id).some((entry) => entry.provider === "deepseek"), true);
  assert.throws(() => controlPlane.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "description_suggestion", revisionId: updated.currentRevision.revisionId, revisionVersion: 2, fencingToken: 3, provider: { provider: "unknown", model: "unknown-v1" }, idempotencyKey: "generation-unsupported-001" }), ConflictError);
});

test("candidate images, private receipts, and render sources are fenced to the current revision", () => {
  const { cp, owner, workspace } = setup();
  const project = cp.createProject(owner, { workspaceId: workspace.id, name: "Candidate" });
  const initial = cp.createRevision(owner, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "candidate-initial" });
  cp.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "generation-worker", role: "worker" });
  const image = cp.createAsset(owner, { workspaceId: workspace.id, projectId: project.id, kind: "image", objectKey: `private/${workspace.id}/source/image`, uploadIntent: { contentType: "image/png", byteSize: 100 }, metadata: {}, idempotencyKey: "candidate-image" });
  cp.completeAssetUpload(owner, workspace.id, image.id, { contentType: "image/png", byteSize: 100, idempotencyKey: "candidate-image-complete" });
  const current = cp.getProject(owner, project.id).currentRevision;
  const storyboard = cp.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "storyboard_generation", revisionId: initial.id, revisionVersion: current.revisionVersion, fencingToken: current.fencingToken, provider: { provider: "deepseek", model: "deepseek-v4-flash" }, idempotencyKey: "candidate-storyboard" });
  const storyboardLease = cp.claimTask({ workspaceId: workspace.id, workerId: "generation-worker" });
  cp.completeTaskLease({ workspaceId: workspace.id, taskId: storyboard.id, workerId: "generation-worker", leaseToken: storyboardLease.leaseToken, state: "succeeded", result: {
    scenes: Array.from({ length: 4 }, () => ({ purpose: "purpose", duration_seconds: 5, visual: "visual", narration: "narration" })),
    directions: Array.from({ length: 3 }, () => ({ label: "direction", summary: "summary", mood: "calm" }))
  } });
  const fenced = cp.getProject(owner, project.id).currentRevision;
  const candidate = cp.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "candidate_generation", revisionId: fenced.revisionId, revisionVersion: fenced.revisionVersion, fencingToken: fenced.fencingToken, provider: { provider: "agnes", model: "agnes-video-v2.0" }, storyboardTaskId: storyboard.id, directionIndex: 0, imageAssetId: image.id, idempotencyKey: "candidate-video" });
  assert.equal(cp.tasks.get(candidate.id).input.imageAssetId, image.id);
  const lease = cp.claimTask({ workspaceId: workspace.id, workerId: "generation-worker" });
  const result = { candidate: { name: "Candidate", summary: "Synthetic", duration: "5s", mood: "calm" }, receipt: { object_key: `private/${workspace.id}/provider-result/video.mp4`, sha256: "b".repeat(64), mime_type: "video/mp4", byte_size: 2048, access: "private" } };
  const completed = cp.completeTaskLease({ workspaceId: workspace.id, taskId: candidate.id, workerId: "generation-worker", leaseToken: lease.leaseToken, state: "succeeded", result });
  const candidateAssetId = completed.effect.candidate_asset_id;
  const candidateRevisionId = completed.effect.revision_id;
  assert.equal(cp.candidateReceipts[0].revisionId, candidateRevisionId);
  assert.equal(cp.revisions.get(candidateRevisionId).projection.selectedCandidateId, candidateAssetId);
  const render = cp.createTask(owner, { workspaceId: workspace.id, projectId: project.id, revisionId: candidateRevisionId, type: "render", input: { source_asset_id: candidateAssetId, profile: "vertical" }, idempotencyKey: "candidate-render" });
  assert.equal(render.status, "queued");
  const next = cp.createRevision(owner, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "candidate-next" });
  assert.equal(cp.getTask(owner, render.id).status, "expired");
  assert.throws(() => cp.createTask(owner, { workspaceId: workspace.id, projectId: project.id, revisionId: next.id, type: "render", input: { source_asset_id: candidateAssetId, profile: "vertical" }, idempotencyKey: "candidate-stale-source" }), ConflictError);
  assert.throws(() => cp.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "candidate_generation", revisionId: next.id, revisionVersion: cp.getProject(owner, project.id).currentRevision.revisionVersion, fencingToken: cp.getProject(owner, project.id).currentRevision.fencingToken, provider: { provider: "agnes", model: "agnes-video-v2.0" }, storyboardTaskId: storyboard.id, directionIndex: 0, imageAssetId: candidateAssetId, idempotencyKey: "candidate-video-input" }), ValidationError);
});
