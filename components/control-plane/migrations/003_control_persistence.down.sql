-- Conditional rollback for 003_control_persistence.sql. Prefer a verified
-- backup restore once durable NXT-004 data has been written.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM revisions) OR
     EXISTS (SELECT 1 FROM approvals) OR
     EXISTS (SELECT 1 FROM exports) OR
     EXISTS (SELECT 1 FROM idempotency_records) OR
     EXISTS (SELECT 1 FROM assets WHERE object_key IS NULL) OR
     EXISTS (SELECT 1 FROM workspace_memberships WHERE role = 'worker') THEN
    RAISE EXCEPTION 'rollback refused: NXT-004 durable data is present';
  END IF;
END $$;

DROP TRIGGER IF EXISTS audit_records_immutable ON audit_records;
DROP TRIGGER IF EXISTS audit_records_no_truncate ON audit_records;
DROP FUNCTION IF EXISTS reject_audit_record_mutation();

ALTER TABLE audit_records DROP CONSTRAINT IF EXISTS audit_records_workspace_id_fkey;
ALTER TABLE audit_records ADD CONSTRAINT audit_records_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;

DROP TABLE IF EXISTS exports;
DROP TABLE IF EXISTS approvals;
DROP TABLE IF EXISTS idempotency_records;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_workspace_revision_fkey;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_workspace_parent_fkey;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_lease_shape_check;
ALTER TABLE tasks
  DROP COLUMN IF EXISTS revision_id,
  DROP COLUMN IF EXISTS parent_task_id,
  DROP COLUMN IF EXISTS attempt,
  DROP COLUMN IF EXISTS deadline_at,
  DROP COLUMN IF EXISTS result,
  DROP COLUMN IF EXISTS error,
  DROP COLUMN IF EXISTS lease_owner,
  DROP COLUMN IF EXISTS lease_token,
  DROP COLUMN IF EXISTS lease_expires_at;

ALTER TABLE assets DROP COLUMN IF EXISTS upload_intent;
ALTER TABLE assets ALTER COLUMN object_key SET NOT NULL;

DROP TABLE IF EXISTS revisions;
ALTER TABLE projects DROP COLUMN IF EXISTS version;

ALTER TABLE workspace_memberships DROP CONSTRAINT IF EXISTS workspace_memberships_role_check;
ALTER TABLE workspace_memberships ADD CONSTRAINT workspace_memberships_role_check
  CHECK (role IN ('owner', 'admin', 'member', 'viewer'));

DO $$
BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations
    WHERE name = '003_control_persistence.sql';
  END IF;
END $$;

COMMIT;
