import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createHttpService } from "../src/http.js";
import { ApprovalRequiredError, IdempotencyConflictError, ResourceNotFoundError, StaleRevisionError, UnauthorizedError } from "../src/index.js";
import { PostgresControlPlane } from "../src/postgres.js";
import { S3ObjectStore } from "../src/object-store.js";
import { InMemoryJobStore, MediaWorker, S3CompatibleHttpClient, S3PrivateObjectStore } from "../../media-worker/src/index.js";

const { Pool } = pg;
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for PostgreSQL integration tests");

const migrationsPath = resolve(dirname(fileURLToPath(import.meta.url)), "../migrations");
const owner = { userId: "owner" };
const s3Endpoint = process.env.TEST_S3_ENDPOINT;
const s3Bucket = process.env.TEST_S3_BUCKET;
const s3AccessKey = process.env.TEST_S3_ACCESS_KEY;
const s3SecretKey = process.env.TEST_S3_SECRET_KEY;

test("migrations serialize startup and upgrade legacy task state", async () => {
  await withDatabase(async (url) => {
    const seed = new Pool({ connectionString: url });
    const migration001 = await readFile(resolve(migrationsPath, "001_control_plane.sql"), "utf8");
    await seed.query(migration001);
    await seed.query("INSERT INTO workspaces(id, name) VALUES ($1, $2)", ["legacy-ws", "Legacy"]);
    await seed.query("INSERT INTO projects(id, workspace_id, name) VALUES ($1, $2, $3)", ["legacy-project", "legacy-ws", "Legacy"]);
    await seed.query(`
      INSERT INTO tasks(
        id, workspace_id, project_id, type, idempotency_key, timeout_seconds,
        status, status_reference
      ) VALUES ($1, $2, $3, $4, $5, $6, 'running', $7::jsonb)
    `, ["legacy-task", "legacy-ws", "legacy-project", "render", "legacy-key", 900, JSON.stringify({ state: "running" })]);
    await seed.end();

    const left = new PostgresControlPlane({ connection: url });
    const right = new PostgresControlPlane({ connection: url });
    await Promise.all([left.start(), right.start()]);
    const status = await left.pool.query("SELECT status, status_reference FROM tasks WHERE id = $1", ["legacy-task"]);
    assert.equal(status.rows[0].status, "in_progress");
    assert.equal(status.rows[0].status_reference.state, "in_progress");
    const recovered = await left.claimTask({ workerId: "legacy-worker", leaseSeconds: 60 });
    assert.equal(recovered.id, "legacy-task");
    assert.equal(recovered.leaseToken, "1");
    const ledger = await left.pool.query("SELECT name FROM control_plane_schema_migrations ORDER BY name");
    assert.deepEqual(ledger.rows.map((row) => row.name), [
      "001_control_plane.sql",
      "002_contract_reconciliation.sql",
      "003_control_persistence.sql",
      "004_web_runtime_contract.sql",
      "005_revision_approval_gate.sql",
      "006_render_receipts.sql",
      "007_project_generation.sql",
      "008_candidate_receipts.sql"
    ]);
    await Promise.all([left.close(), right.close()]);

    const tamper = new Pool({ connectionString: url });
    await tamper.query(`
      INSERT INTO control_plane_schema_migrations(name, checksum)
      VALUES ('999_missing.sql', $1)
    `, ["f".repeat(64)]);
    const missingFile = new PostgresControlPlane({ connection: url });
    await assert.rejects(() => missingFile.start(), /Applied migration file is missing/);
    await missingFile.close();
    await tamper.query("DELETE FROM control_plane_schema_migrations WHERE name = '999_missing.sql'");
    await tamper.query(`
      UPDATE control_plane_schema_migrations SET checksum = $1
      WHERE name = '003_control_persistence.sql'
    `, ["0".repeat(64)]);
    const checksumMismatch = new PostgresControlPlane({ connection: url });
    await assert.rejects(() => checksumMismatch.start(), /checksum mismatch/);
    await checksumMismatch.close();
    await tamper.end();
  });
});

test("empty migration rollback scripts execute conditionally", async () => {
  await withDatabase(async (url) => {
    const adapter = new PostgresControlPlane({ connection: url });
    await adapter.start();
    const down008 = await readFile(resolve(migrationsPath, "008_candidate_receipts.down.sql"), "utf8");
    const down006 = await readFile(resolve(migrationsPath, "006_render_receipts.down.sql"), "utf8");
    const down005 = await readFile(resolve(migrationsPath, "005_revision_approval_gate.down.sql"), "utf8");
    const down004 = await readFile(resolve(migrationsPath, "004_web_runtime_contract.down.sql"), "utf8");
    const down003 = await readFile(resolve(migrationsPath, "003_control_persistence.down.sql"), "utf8");
    const down002 = await readFile(resolve(migrationsPath, "002_contract_reconciliation.down.sql"), "utf8");
    const rollbackClient = await adapter.pool.connect();
    try {
      await rollbackClient.query(down008);
      await rollbackClient.query(down006);
      await rollbackClient.query(down005);
      await rollbackClient.query(down004);
      const rolledBack004 = await rollbackClient.query(`
        SELECT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'assets'::regclass AND conname = 'assets_workspace_id_key'
        ) AS workspace_asset_key,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'assets' AND column_name = 'status'
        ) AS asset_status
      `);
      assert.equal(rolledBack004.rows[0].workspace_asset_key, false);
      assert.equal(rolledBack004.rows[0].asset_status, false);
      await rollbackClient.query(down003);
    } finally {
      rollbackClient.release();
    }
    const downgraded = await adapter.pool.query(`
      SELECT to_regclass('public.revisions') AS revisions,
             EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'approvals' AND column_name = 'decided_by_subject_id'
             ) AS approval_subject,
             EXISTS (
               SELECT 1 FROM control_plane_schema_migrations
               WHERE name = '003_control_persistence.sql'
             ) AS ledger_entry,
             EXISTS (
               SELECT 1 FROM control_plane_schema_migrations
               WHERE name = '005_revision_approval_gate.sql'
             ) AS approval_ledger_entry
    `);
    assert.equal(downgraded.rows[0].revisions, null);
    assert.equal(downgraded.rows[0].approval_subject, false);
    assert.equal(downgraded.rows[0].ledger_entry, false);
    assert.equal(downgraded.rows[0].approval_ledger_entry, false);
    await adapter.close();

    const restarted = new PostgresControlPlane({ connection: url });
    await restarted.start();
    const reapplied = await restarted.pool.query(`
      SELECT to_regclass('public.revisions') AS revisions,
             EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'approvals' AND column_name = 'decided_by_subject_id'
             ) AS approval_subject,
             EXISTS (
               SELECT 1 FROM control_plane_schema_migrations
               WHERE name = '003_control_persistence.sql'
             ) AS ledger_entry,
             EXISTS (
               SELECT 1 FROM control_plane_schema_migrations
               WHERE name = '005_revision_approval_gate.sql'
             ) AS approval_ledger_entry
    `);
    assert.equal(reapplied.rows[0].revisions, "revisions");
    assert.equal(reapplied.rows[0].approval_subject, true);
    assert.equal(reapplied.rows[0].ledger_entry, true);
    assert.equal(reapplied.rows[0].approval_ledger_entry, true);

    const client = await restarted.pool.connect();
    try {
      await client.query(down008);
      await client.query(down006);
      await client.query(down005);
      await client.query(down004);
      await client.query(down003);
      await client.query(down002);
    } finally {
      client.release();
      await restarted.close();
    }
  });
});

test("durable workflow survives restart and enforces idempotency, fencing, deadlines, audit, and pagination", async () => {
  await withDatabase(async (url) => {
    const first = new PostgresControlPlane({ connection: url });
    await first.start();

    const [workspace, duplicateWorkspace] = await Promise.all([
      first.createWorkspace(owner, { name: "Primary", idempotencyKey: "workspace-key-0001" }),
      first.createWorkspace(owner, { name: "Primary", idempotencyKey: "workspace-key-0001" })
    ]);
    assert.equal(duplicateWorkspace.id, workspace.id);
    const secondary = await first.createWorkspace(owner, { name: "Secondary", idempotencyKey: "workspace-key-0002" });

    const hostileName = "project ' ; SELECT pg_sleep(10); --";
    const primaryProject = await first.createProject(owner, {
      workspaceId: workspace.id, name: hostileName, idempotencyKey: "same-project-key"
    });
    const secondaryProject = await first.createProject(owner, {
      workspaceId: secondary.id, name: "Secondary project", idempotencyKey: "same-project-key"
    });
    assert.notEqual(primaryProject.id, secondaryProject.id);
    assert.equal((await first.getProject(owner, primaryProject.id)).name, hostileName);
    await assert.rejects(() => first.getWorkspace({ userId: "outsider" }, workspace.id), UnauthorizedError);
    await assert.rejects(() => first.createAsset(owner, {
      workspaceId: workspace.id,
      projectId: secondaryProject.id,
      kind: "image",
      idempotencyKey: "cross-workspace-asset-key"
    }), ResourceNotFoundError);
    await assert.rejects(() => first.createProject(owner, {
      workspaceId: workspace.id, name: "Different", idempotencyKey: "same-project-key"
    }), IdempotencyConflictError);

    const canary = "SYNTHETIC_CANARY_NXT004";
    const revision = await first.createRevision(owner, {
      workspaceId: workspace.id,
      projectId: primaryProject.id,
      expectedVersion: 1,
      idempotencyKey: "revision-key-0001",
      manifest: {
        title: "Synthetic",
        raw_provider_response: { value: canary },
        signed_provider_url: `https://provider.invalid/${canary}`
      }
    });
    const sourceAsset = await first.createAsset(owner, {
      workspaceId: workspace.id,
      projectId: primaryProject.id,
      kind: "video",
      objectKey: `private/${workspace.id}/source/durable-upload.mp4`,
      uploadIntent: { contentType: "video/mp4", byteSize: 4096 },
      metadata: {
        media: {
          width: 720,
          height: 1280,
          durationMs: 15_000,
          captions: [{ language: "zh-CN", kind: "subtitles", label: "Synthetic" }]
        }
      },
      idempotencyKey: "asset-upload-key-0001"
    });
    assert.equal(sourceAsset.status, "pending_upload");
    assert.match(sourceAsset.upload.uploadUrl, /^https:\/\/objects\.auto-cut\.invalid\//);
    const readyAsset = await first.completeAssetUpload(owner, workspace.id, sourceAsset.id, {
      etag: "synthetic-etag",
      idempotencyKey: "asset-complete-key-0001"
    });
    assert.equal(readyAsset.status, "ready");
    assert.deepEqual(readyAsset.media.dimensions, { width: 720, height: 1280 });
    assert.equal(readyAsset.media.captions[0].language, "zh-CN");
    assert.equal((await first.listAssets(owner, workspace.id)).length, 1);
    const render = await first.createTask(owner, {
      workspaceId: workspace.id,
      projectId: primaryProject.id,
      revisionId: revision.id,
      type: "render",
      input: { source_asset_id: readyAsset.id, profile: "vertical" },
      idempotencyKey: "render-key-0001"
    });
    const generation = await first.createTask(owner, {
      workspaceId: workspace.id,
      projectId: primaryProject.id,
      revisionId: revision.id,
      type: "generation",
      idempotencyKey: "generation-filter-key-0001",
      input: {
        providerRequest: {
          provider: "agnes",
          model: "agnes-video-v2",
          kind: "video",
          prompt: "Synthetic generation",
          duration_seconds: 5,
          aspect_ratio: "9:16",
          inputs: [{ asset_id: "asset-source", kind: "image", signed_url: "https://example.invalid/?token=hidden" }],
          options: { token: "must-not-persist" },
          api_key: "must-not-persist"
        }
      }
    });
    await first.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "generation-worker", role: "worker" });
    const generationLease = await first.claimTask({
      workerId: "generation-worker", leaseSeconds: 60, taskType: "generation", workerScope: true
    });
    assert.equal(generationLease.id, generation.id);
    assert.equal(generationLease.type, "generation");
    assert.deepEqual(generationLease.input, {
      providerRequest: {
        provider: "agnes",
        model: "agnes-video-v2",
        kind: "video",
        prompt: "Synthetic generation",
        duration_seconds: 5,
        aspect_ratio: "9:16",
        inputs: [{ asset_id: "asset-source", kind: "image" }],
        options: {}
      }
    });
    await first.completeTaskLease({
      workspaceId: workspace.id, taskId: generation.id, workerId: "generation-worker",
      leaseToken: generationLease.leaseToken, state: "failed",
      error: { code: "SYNTHETIC_FAILURE", message: "Synthetic filtered lease", retryable: false }
    });
    const lease1 = await first.claimTask({ workspaceId: workspace.id, workerId: "worker-a", leaseSeconds: 60 });
    assert.equal(lease1.id, render.id);
    await first.pool.query("UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [render.id]);
    const lease2 = await first.claimTask({ workspaceId: workspace.id, workerId: "worker-b", leaseSeconds: 60 });
    assert.equal(BigInt(lease2.leaseToken) > BigInt(lease1.leaseToken), true);
    await assert.rejects(() => first.completeTaskLease({
      workspaceId: workspace.id, taskId: render.id, workerId: "worker-a",
      leaseToken: lease1.leaseToken, state: "succeeded"
    }));
    const terminalAttempts = await Promise.allSettled([
      first.completeTaskLease({
        workspaceId: workspace.id, taskId: render.id, workerId: "worker-b",
        leaseToken: lease2.leaseToken, state: "succeeded",
        result: {
          normalized: { asset_id: "asset-synthetic" },
          raw_provider_response: { value: canary },
          signed_provider_url: `https://provider.invalid/${canary}`
        }
      }),
      first.completeTaskLease({
        workspaceId: workspace.id, taskId: render.id, workerId: "worker-b",
        leaseToken: lease2.leaseToken, state: "succeeded"
      })
    ]);
    assert.equal(terminalAttempts.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.equal((await first.getTask(owner, render.id)).status, "succeeded");
    await first.setTaskProjection(owner, render.id, {
      progress: { stageId: "compose", percent: 100, message: "Complete" },
      stages: [{ id: "compose", label: "Compose", state: "complete", percent: 100 }],
      mediaAssetId: readyAsset.id,
      previewAssetId: readyAsset.id
    });
    const projectedRender = await first.getTask(owner, render.id);
    assert.deepEqual(projectedRender.progress, { stageId: "compose", percent: 100, message: "Complete" });
    assert.equal(projectedRender.previewAssetId, readyAsset.id);

    const deadlineTask = await first.createTask(owner, {
      workspaceId: workspace.id,
      revisionId: revision.id,
      type: "generation",
      timeoutSeconds: 60,
      idempotencyKey: "deadline-key-0001"
    });
    const deadlineLease = await first.claimTask({ workspaceId: workspace.id, workerId: "worker-c", leaseSeconds: 60 });
    assert.equal(deadlineLease.id, deadlineTask.id);
    await first.pool.query("UPDATE tasks SET deadline_at = now() - interval '1 second' WHERE id = $1", [deadlineTask.id]);
    await assert.rejects(() => first.completeTaskLease({
      workspaceId: workspace.id, taskId: deadlineTask.id, workerId: "worker-c",
      leaseToken: deadlineLease.leaseToken, state: "succeeded"
    }));
    assert.equal((await first.getTask(owner, deadlineTask.id)).status, "expired");
    const retriedDeadline = await first.retryTask(owner, workspace.id, deadlineTask.id, {
      idempotencyKey: "deadline-retry-key-0001"
    });
    assert.equal(retriedDeadline.parentTaskId, deadlineTask.id);
    assert.equal(retriedDeadline.attempt, 2);
    assert.equal(retriedDeadline.retryCount, 1);

    const [approval, approvalReplay] = await Promise.all([0, 1].map(() => first.recordApproval(owner, {
      workspaceId: workspace.id,
      revisionId: revision.id,
      renderTaskId: render.id,
      idempotencyKey: "approval-key-0001"
    })));
    assert.equal(approvalReplay.id, approval.id);
    assert.equal(approval.decidedBySubjectId, owner.userId);
    const exported = await first.createExport(owner, {
      workspaceId: workspace.id,
      revisionId: revision.id,
      renderTaskId: render.id,
      approvalId: approval.id,
      idempotencyKey: "export-key-0001"
    });
    await first.setExportDownload(owner, exported.id, {
      downloadUrl: "https://objects.invalid/synthetic-export",
      expiresAt: "2030-01-01T00:00:00.000Z"
    });

    for (let index = 0; index < 4; index += 1) {
      await first.createProject(owner, {
        workspaceId: workspace.id,
        name: `Page ${index}`,
        idempotencyKey: `page-project-key-${index}`
      });
    }
    const page1 = await first.listProjectsPage(owner, workspace.id, { limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);
    const insertedAfterCursor = await first.createProject(owner, {
      workspaceId: workspace.id, name: "Inserted later", idempotencyKey: "page-project-key-later"
    });
    const page2 = await first.listProjectsPage(owner, workspace.id, { limit: 10, cursor: page1.nextCursor });
    assert.equal(page2.items.some((item) => page1.items.some((firstItem) => firstItem.id === item.id)), false);
    assert.equal(page2.items.some((item) => item.id === insertedAfterCursor.id), false);

    await first.pool.query(`
      INSERT INTO projects(id, workspace_id, name, description)
      SELECT 'plan-project-' || value, $1, 'Plan probe ' || value, ''
      FROM generate_series(1, 2000) AS value
    `, [workspace.id]);
    await first.pool.query("ANALYZE projects");
    await first.pool.query("ANALYZE tasks");
    const planner = await first.pool.connect();
    try {
      await planner.query("BEGIN");
      await planner.query("SET LOCAL enable_seqscan = off");
      const projectPlan = await planner.query(`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT * FROM projects
        WHERE workspace_id = $1
          AND (created_at, id) < ($2::timestamptz, $3)
        ORDER BY created_at DESC, id DESC
        LIMIT 25
      `, [workspace.id, "2100-01-01T00:00:00.000Z", "zzzz"]);
      assert.match(JSON.stringify(projectPlan.rows[0]["QUERY PLAN"]), /projects_workspace_page_idx/);
      const deadlinePlan = await planner.query(`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT id FROM tasks
        WHERE status IN ('queued', 'in_progress') AND deadline_at <= now()
        ORDER BY deadline_at, id
        LIMIT 100
      `);
      assert.match(JSON.stringify(deadlinePlan.rows[0]["QUERY PLAN"]), /tasks_deadline_idx/);
      await planner.query("ROLLBACK");
    } finally {
      await planner.query("ROLLBACK").catch(() => {});
      planner.release();
    }

    const persistedJson = await first.pool.query("SELECT manifest FROM revisions WHERE id = $1", [revision.id]);
    assert.doesNotMatch(JSON.stringify(persistedJson.rows[0].manifest), new RegExp(canary));
    assert.equal(Object.hasOwn(persistedJson.rows[0].manifest, "raw_provider_response"), false);
    assert.equal(Object.hasOwn(persistedJson.rows[0].manifest, "signed_provider_url"), false);
    const taskResult = await first.pool.query("SELECT result FROM tasks WHERE id = $1", [render.id]);
    assert.doesNotMatch(JSON.stringify(taskResult.rows[0].result), new RegExp(canary));
    assert.equal(Object.hasOwn(taskResult.rows[0].result ?? {}, "raw_provider_response"), false);
    assert.equal(Object.hasOwn(taskResult.rows[0].result ?? {}, "signed_provider_url"), false);

    const terminalAudit = await first.pool.query(`
      SELECT count(*)::integer AS count FROM audit_records
      WHERE workspace_id = $1 AND entity_id = $2 AND action = 'task.succeeded'
    `, [workspace.id, render.id]);
    assert.equal(terminalAudit.rows[0].count, 1);
    await assert.rejects(
      () => first.pool.query("UPDATE audit_records SET action = $1 WHERE workspace_id = $2", ["tampered", workspace.id]),
      (error) => error.code === "55000"
    );
    await assert.rejects(
      () => first.pool.query("DELETE FROM audit_records WHERE workspace_id = $1", [workspace.id]),
      (error) => error.code === "55000"
    );
    await assert.rejects(
      () => first.pool.query("TRUNCATE audit_records"),
      (error) => error.code === "55000"
    );

    await first.close();
    await first.close();
    await assert.rejects(() => first.pool.query("SELECT 1"));

    const second = new PostgresControlPlane({ connection: url });
    const service = createHttpService({
      controlPlane: second,
      port: 0,
      verifyBearer: async () => ({
        subject_id: "owner",
        subject_type: "user",
        memberships: [{ workspace_id: workspace.id, role: "owner" }]
      })
    });
    await service.start();
    const address = service.address();
    const durableFacts = await second.pool.query(`
      SELECT EXISTS (SELECT 1 FROM projects WHERE id = $1) AS project,
             EXISTS (SELECT 1 FROM revisions WHERE id = $2) AS revision,
             EXISTS (SELECT 1 FROM tasks WHERE id = $3) AS task,
             EXISTS (SELECT 1 FROM approvals WHERE id = $4) AS approval,
             EXISTS (SELECT 1 FROM exports WHERE id = $5) AS export
    `, [primaryProject.id, revision.id, render.id, approval.id, exported.id]);
    assert.deepEqual(durableFacts.rows[0], {
      project: true,
      revision: true,
      task: true,
      approval: true,
      export: true
    });
    const ready = await fetch(`http://127.0.0.1:${address.port}/readyz`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).dependencies.postgresql_repository, "ready");
    const tasks = await fetch(`http://127.0.0.1:${address.port}/v1/workspaces/${workspace.id}/tasks`, {
      headers: { Authorization: "Bearer synthetic" }
    });
    assert.equal(tasks.status, 200);
    assert.equal((await tasks.json()).items.some((item) => item.id === render.id), true);
    const durableAssets = await fetch(`http://127.0.0.1:${address.port}/v1/workspaces/${workspace.id}/assets`, {
      headers: { Authorization: "Bearer synthetic" }
    });
    assert.equal((await durableAssets.json()).items[0].media.preview_url.startsWith("https://objects.auto-cut.invalid/"), true);
    const download = await second.getExportDownload(owner, workspace.id, exported.id);
    assert.equal(download.downloadUrl, "https://objects.invalid/synthetic-export");
    const nextRevision = await second.createRevision(owner, {
      workspaceId: workspace.id,
      projectId: primaryProject.id,
      expectedVersion: 2,
      manifest: { selected_candidate_id: "synthetic-next" },
      idempotencyKey: "revision-key-0002"
    });
    assert.equal(nextRevision.version, 2);
    assert.equal((await second.getTask(owner, render.id)).status, "expired");
    assert.equal((await second.getApproval(owner, workspace.id, approval.id)).state, "revoked");
    assert.equal((await second.getExport(owner, workspace.id, exported.id)).state, "expired");
    await assert.rejects(() => second.getExportDownload(owner, workspace.id, exported.id), ApprovalRequiredError);
    await assert.rejects(() => second.recordApproval(owner, {
      workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
      idempotencyKey: "approval-key-0001"
    }), StaleRevisionError);
    await assert.rejects(() => second.createExport(owner, {
      workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
      approvalId: approval.id, idempotencyKey: "export-key-0001"
    }), ApprovalRequiredError);
    await assert.rejects(() => second.createTask(owner, {
      workspaceId: workspace.id, projectId: primaryProject.id, revisionId: revision.id, type: "render",
      input: { source_asset_id: readyAsset.id, profile: "vertical" }, idempotencyKey: "stale-render-after-revision"
    }), StaleRevisionError);
    const gateAudit = await second.pool.query(`
      SELECT action, count(*)::integer AS count FROM audit_records
      WHERE workspace_id = $1
        AND (
          (action = 'task.expired' AND entity_id = $2)
          OR action IN ('approval.revoked', 'export.expired')
        )
      GROUP BY action
    `, [workspace.id, render.id]);
    assert.deepEqual(Object.fromEntries(gateAudit.rows.map((row) => [row.action, row.count])), {
      "task.expired": 1,
      "approval.revoked": 1,
      "export.expired": 1
    });
    assert.equal((await second.listAuditRecords(owner, workspace.id)).length > 0, true);
    assert.equal((await second.createProject(owner, {
      workspaceId: workspace.id, name: hostileName, idempotencyKey: "same-project-key"
    })).id, primaryProject.id);
    await service.stop();
    await service.stop();
    assert.equal(second.isReady(), false);
  });
});

test("verified render publication persists a receipt and links the reused export", async () => {
  await withDatabase(async (url) => {
    let sequence = 0;
    const objectStore = {
      key: ({ workspaceId, assetId, purpose = "source" }) => `private/${workspaceId}/${purpose}/${assetId}`,
      uploadUrl: (key) => `https://objects.invalid/${key}?operation=put`,
      downloadUrl: (key) => `https://objects.invalid/${key}?operation=get`,
      signUrl: ({ key, method }) => `http://minio.invalid/${key}?method=${method}`,
      async head(key) {
        return { byteSize: key.includes("/render/") ? 8192 : 4096, contentType: "video/mp4", etag: `etag-${key.split("/").at(-1)}` };
      }
    };
    const adapter = new PostgresControlPlane({ connection: url, objectStore, idFactory: () => `receipt-${++sequence}` });
    await adapter.start();
    try {
      const workspace = await adapter.createWorkspace(owner, { name: "Receipt workspace", idempotencyKey: "receipt-workspace-key" });
      const project = await adapter.createProject(owner, { workspaceId: workspace.id, name: "Receipt project", idempotencyKey: "receipt-project-key" });
      const revision = await adapter.createRevision(owner, {
        workspaceId: workspace.id, projectId: project.id, manifest: { title: "Synthetic receipt" }, idempotencyKey: "receipt-revision-key"
      });
      const source = await adapter.createAsset(owner, {
        workspaceId: workspace.id, projectId: project.id, kind: "video",
        uploadIntent: { contentType: "video/mp4", byteSize: 4096 }, idempotencyKey: "receipt-source-key"
      });
      await adapter.completeAssetUpload(owner, workspace.id, source.id, { idempotencyKey: "receipt-source-complete-key" });
      const render = await adapter.createTask(owner, {
        workspaceId: workspace.id, projectId: project.id, revisionId: revision.id, type: "render",
        input: { source_asset_id: source.id, profile: "vertical" }, idempotencyKey: "receipt-render-key"
      });
      const lease = await adapter.claimTask({ workspaceId: workspace.id, workerId: "renderer-local", taskType: "render", leaseSeconds: 60 });
      assert.equal(lease.id, render.id);
      assert.equal(lease.renderDescriptor.sourceAssetId, source.id);
      const completed = await adapter.completeTaskLease({
        workspaceId: workspace.id, taskId: render.id, workerId: "renderer-local", leaseToken: lease.leaseToken, state: "succeeded",
        result: {
          output_object_key: lease.renderDescriptor.outputObjectKey,
          media: { width: 360, height: 640, durationMs: 4000, contentType: "video/mp4", captions: [] },
          render_receipt: { schemaVersion: "1.0", validation: { probePassed: true, fullDecodePassed: true } }
        }
      });
      assert.ok(completed.previewAssetId);
      const receiptFacts = await adapter.pool.query(`
        SELECT rr.id, rr.task_id, rr.output_asset_id, rr.receipt, rr.provenance,
               t.preview_asset_id, t.output_asset_id
        FROM render_receipts rr JOIN tasks t ON t.workspace_id = rr.workspace_id AND t.id = rr.task_id
        WHERE rr.workspace_id = $1 AND rr.task_id = $2
      `, [workspace.id, render.id]);
      assert.equal(receiptFacts.rowCount, 1);
      assert.equal(receiptFacts.rows[0].output_asset_id, completed.previewAssetId);
      assert.equal(receiptFacts.rows[0].preview_asset_id, completed.previewAssetId);
      assert.equal(receiptFacts.rows[0].receipt.validation.fullDecodePassed, true);
      assert.equal(receiptFacts.rows[0].provenance.contentType, "video/mp4");

      const approval = await adapter.recordApproval(owner, {
        workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
        decision: "approved", idempotencyKey: "receipt-approval-key"
      });
      const exported = await adapter.createExport(owner, {
        workspaceId: workspace.id, revisionId: revision.id, renderTaskId: render.id,
        approvalId: approval.id, profile: "vertical", idempotencyKey: "receipt-export-key"
      });
      assert.equal(exported.state, "succeeded");
      const exportFacts = await adapter.pool.query("SELECT render_receipt_id FROM exports WHERE workspace_id = $1 AND id = $2", [workspace.id, exported.id]);
      assert.equal(exportFacts.rows[0].render_receipt_id, receiptFacts.rows[0].id);
    } finally {
      await adapter.close();
    }
  });
});

test("fenced storyboard completion atomically publishes one revision and rejects an old lease", async () => {
  await withDatabase(async (url) => {
    const adapter = new PostgresControlPlane({ connection: url });
    await adapter.start();
    try {
      const workspace = await adapter.createWorkspace(owner, { name: "Generation", idempotencyKey: "generation-workspace-key" });
      const project = await adapter.createProject(owner, { workspaceId: workspace.id, name: "Project", idempotencyKey: "generation-project-key" });
      const source = await adapter.createRevision(owner, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "generation-source-revision" });
      const current = await adapter.getProject(owner, project.id);
      await adapter.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "generation-worker", role: "worker" });
      const task = await adapter.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "storyboard_generation", revisionId: source.id, revisionVersion: source.version, fencingToken: current.version, provider: { provider: "deepseek", model: "deepseek-v4-flash" }, idempotencyKey: "storyboard-task-key" });
      const lease = await adapter.claimTask({ workspaceId: workspace.id, workerId: "generation-worker", taskType: "generation", workerScope: true });
      const result = { scenes: Array.from({ length: 4 }, (_value, index) => ({ purpose: `purpose ${index}`, duration_seconds: 5, visual: "visual", narration: "narration" })), directions: Array.from({ length: 3 }, (_value, index) => ({ label: `direction ${index}`, summary: "summary", mood: "calm" })) };
      await assert.rejects(() => adapter.completeTaskLease({ workspaceId: workspace.id, taskId: task.id, workerId: "generation-worker", leaseToken: lease.leaseToken, state: "succeeded", result: { ...result, scenes: result.scenes.slice(0, 3) } }));
      assert.equal((await adapter.listRevisions(owner, workspace.id, project.id)).length, 1);
      assert.equal((await adapter.getTask(owner, task.id)).status, "in_progress");
      const completed = await adapter.completeTaskLease({ workspaceId: workspace.id, taskId: task.id, workerId: "generation-worker", leaseToken: lease.leaseToken, state: "succeeded", result });
      assert.equal(completed.status, "succeeded");
      const facts = await adapter.pool.query("SELECT effect FROM tasks WHERE id = $1", [task.id]);
      assert.equal(facts.rows[0].effect.kind, "storyboard");
      assert.equal((await adapter.listRevisions(owner, workspace.id, project.id)).length, 2);
      const fencedProject = await adapter.getProject(owner, project.id);
      const candidate = await adapter.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "candidate_generation", revisionId: fencedProject.currentRevision.revisionId, revisionVersion: fencedProject.currentRevision.revisionVersion, fencingToken: fencedProject.currentRevision.fencingToken, provider: { provider: "agnes", model: "agnes-video-v2.0" }, storyboardTaskId: task.id, directionIndex: 1, idempotencyKey: "candidate-task-key" });
      const candidateLease = await adapter.claimTask({ workspaceId: workspace.id, workerId: "generation-worker", taskType: "generation", workerScope: true });
      const candidateResult = { candidate: { name: "Candidate", summary: "Synthetic", duration: "5s", mood: "calm" }, receipt: {
        object_key: `private/${workspace.id}/provider-result/synthetic-candidate.mp4`, sha256: "a".repeat(64), mime_type: "video/mp4", byte_size: 1024, access: "private"
      } };
      const candidateAttempts = await Promise.allSettled([0, 1].map(() => adapter.completeTaskLease({ workspaceId: workspace.id, taskId: candidate.id, workerId: "generation-worker", leaseToken: candidateLease.leaseToken, state: "succeeded", result: candidateResult })));
      assert.equal(candidateAttempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
      const candidateCompleted = candidateAttempts.find((attempt) => attempt.status === "fulfilled").value;
      assert.equal(candidateCompleted.effect.kind, "candidate_asset");
      const receiptFacts = await adapter.pool.query("SELECT asset_id, direction_index FROM candidate_receipts WHERE task_id = $1", [candidate.id]);
      assert.equal(receiptFacts.rowCount, 1);
      assert.equal(receiptFacts.rows[0].direction_index, 1);
      await assert.rejects(() => adapter.completeTaskLease({ workspaceId: workspace.id, taskId: task.id, workerId: "generation-worker", leaseToken: lease.leaseToken, state: "succeeded", result }));
      assert.equal((await adapter.listRevisions(owner, workspace.id, project.id)).length, 3);
      await adapter.close();
      const restarted = new PostgresControlPlane({ connection: url });
      await restarted.start();
      const recoveredCandidate = await restarted.getTask(owner, candidate.id);
      assert.equal(recoveredCandidate.effect.kind, "candidate_asset");
      assert.equal((await restarted.pool.query("SELECT count(*)::integer AS count FROM candidate_receipts WHERE task_id = $1", [candidate.id])).rows[0].count, 1);
      const recoveredRevisions = await restarted.listRevisions(owner, workspace.id, project.id);
      assert.equal(recoveredRevisions[0].projection.candidates.length, 1);
      assert.equal(recoveredRevisions[0].projection.selectedCandidateId, recoveredCandidate.effect.candidate_asset_id);
      await restarted.close();
    } finally {
      await adapter.close();
    }
  });
});

test("actual Worker private receipt completes a fenced candidate lease through MinIO", { skip: !s3Endpoint || !s3Bucket || !s3AccessKey || !s3SecretKey }, async () => {
  await withDatabase(async (url) => {
    const objectStore = new S3ObjectStore({ endpoint: s3Endpoint, publicEndpoint: s3Endpoint, bucket: s3Bucket, accessKey: s3AccessKey, secretKey: s3SecretKey });
    const adapter = new PostgresControlPlane({ connection: url, objectStore });
    await adapter.start();
    try {
      const workspace = await adapter.createWorkspace(owner, { name: "Worker handoff", idempotencyKey: "worker-handoff-workspace" });
      const project = await adapter.createProject(owner, { workspaceId: workspace.id, name: "Worker handoff", idempotencyKey: "worker-handoff-project" });
      const source = await adapter.createRevision(owner, { workspaceId: workspace.id, projectId: project.id, manifest: {}, idempotencyKey: "worker-handoff-revision" });
      await adapter.addWorkspaceMember(owner, { workspaceId: workspace.id, userId: "worker-handoff", role: "worker" });
      const storyboard = await adapter.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "storyboard_generation", revisionId: source.id, revisionVersion: source.version, fencingToken: (await adapter.getProject(owner, project.id)).version, provider: { provider: "deepseek", model: "deepseek-v4-flash" }, idempotencyKey: "worker-handoff-storyboard" });
      const storyboardLease = await adapter.claimTask({ workspaceId: workspace.id, workerId: "worker-handoff", taskType: "generation", workerScope: true });
      await adapter.completeTaskLease({ workspaceId: workspace.id, taskId: storyboard.id, workerId: "worker-handoff", leaseToken: storyboardLease.leaseToken, state: "succeeded", result: { scenes: Array.from({ length: 4 }, () => ({ purpose: "purpose", duration_seconds: 5, visual: "visual", narration: "narration" })), directions: Array.from({ length: 3 }, (_item, index) => ({ label: `direction ${index}`, summary: "synthetic", mood: "calm" })) } });
      const fence = await adapter.getProject(owner, project.id);
      const candidate = await adapter.createGenerationTask(owner, { workspaceId: workspace.id, projectId: project.id, operation: "candidate_generation", revisionId: fence.currentRevision.revisionId, revisionVersion: fence.currentRevision.revisionVersion, fencingToken: fence.currentRevision.fencingToken, provider: { provider: "agnes", model: "agnes-video-v2.0" }, storyboardTaskId: storyboard.id, directionIndex: 1, idempotencyKey: "worker-handoff-candidate" });
      const lease = await adapter.claimTask({ workspaceId: workspace.id, workerId: "worker-handoff", taskType: "generation", workerScope: true });
      const client = new S3CompatibleHttpClient({ endpoint: s3Endpoint, accessKey: s3AccessKey, secretKey: s3SecretKey, allowInsecureHttp: true });
      const worker = new MediaWorker({ provider: { async submit() { return { externalJobId: "synthetic-task", taskId: "synthetic-task", videoId: "synthetic-video" }; }, async status() { return { state: "completed" }; }, async result() { return { temporaryUrl: "https://provider.invalid/result.mp4", mimeType: "video/mp4" }; }, async cancel() { return { state: "cancelled" }; }, async verifyWebhook() { throw new Error("not used"); } }, jobs: new InMemoryJobStore(), downloader: { async download() { return { body: Buffer.from("0000ftypisomsynthetic-mp4"), contentType: "video/mp4" }; } }, objectStore: new S3PrivateObjectStore({ client, bucket: s3Bucket }), output: { requireMediaValidation: false }, poll: { initialMs: 1, jitter: 0 } });
      const job = await worker.submit({ ...lease.input.providerRequest, request_id: candidate.id, workspace_id: workspace.id, idempotency_key: `control-task:${candidate.id}` });
      await worker.run(job.job_id);
      const completion = await worker.getControlPlaneCompletion(job.job_id);
      assert.ok(completion?.receipt);
      const completed = await adapter.completeTaskLease({ workspaceId: workspace.id, taskId: candidate.id, workerId: "worker-handoff", leaseToken: lease.leaseToken, state: "succeeded", result: { candidate: { name: "direction 1", summary: "synthetic", duration: "", mood: "calm" }, receipt: completion.receipt } });
      const revision = (await adapter.listRevisions(owner, workspace.id, project.id))[0];
      assert.equal(completed.effect.kind, "candidate_asset");
      assert.equal(revision.projection.selectedCandidateId, completed.effect.candidate_asset_id);
      assert.equal((await adapter.pool.query("SELECT count(*)::integer AS count FROM candidate_receipts WHERE task_id = $1", [candidate.id])).rows[0].count, 1);
      assert.equal(Object.hasOwn((await adapter.getTask(owner, candidate.id)), "receipt"), false);
    } finally { await adapter.close(); }
  });
});

async function withDatabase(callback) {
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = new Pool({ connectionString: adminUrl.toString() });
  const name = `nxt004_${randomBytes(8).toString("hex")}`;
  const identifier = quoteIdentifier(name);
  await admin.query(`CREATE DATABASE ${identifier}`);
  const targetUrl = new URL(databaseUrl);
  targetUrl.pathname = `/${name}`;
  let callbackError = null;
  try {
    await callback(targetUrl.toString());
  } catch (error) {
    callbackError = error;
  } finally {
    await admin.query(`DROP DATABASE ${identifier} WITH (FORCE)`);
    await admin.end();
  }
  if (callbackError) throw callbackError;
}

function quoteIdentifier(value) {
  if (!/^nxt004_[0-9a-f]{16}$/.test(value)) throw new Error("unsafe database identifier");
  return `"${value}"`;
}
