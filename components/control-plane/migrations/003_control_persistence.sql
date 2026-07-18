-- Durable Control Plane storage. The migration runner supplies the transaction
-- and serializes application startup with a PostgreSQL advisory lock.

ALTER TABLE workspace_memberships
  DROP CONSTRAINT IF EXISTS workspace_memberships_role_check;
ALTER TABLE workspace_memberships
  ADD CONSTRAINT workspace_memberships_role_check
  CHECK (role IN ('owner', 'admin', 'member', 'viewer', 'worker'));

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (project_id, version),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id) ON DELETE RESTRICT
);

ALTER TABLE assets ALTER COLUMN object_key DROP NOT NULL;
ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS upload_intent JSONB;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS revision_id TEXT,
  ADD COLUMN IF NOT EXISTS parent_task_id TEXT,
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  ADD COLUMN IF NOT EXISTS deadline_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS result JSONB,
  ADD COLUMN IF NOT EXISTS error JSONB,
  ADD COLUMN IF NOT EXISTS lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS lease_token BIGINT NOT NULL DEFAULT 0 CHECK (lease_token >= 0),
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

UPDATE tasks
SET deadline_at = created_at + make_interval(secs => timeout_seconds)
WHERE deadline_at IS NULL;

ALTER TABLE tasks ALTER COLUMN deadline_at SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_workspace_revision_fkey'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_workspace_revision_fkey
      FOREIGN KEY (workspace_id, revision_id) REFERENCES revisions(workspace_id, id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_workspace_parent_fkey'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_workspace_parent_fkey
      FOREIGN KEY (workspace_id, parent_task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_lease_shape_check'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_lease_shape_check CHECK (
      (lease_owner IS NULL AND lease_expires_at IS NULL) OR
      (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
    );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  revision_id TEXT NOT NULL,
  render_task_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('approved', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, revision_id) REFERENCES revisions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, render_task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS exports (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  revision_id TEXT NOT NULL,
  render_task_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  profile TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'in_progress', 'succeeded', 'failed', 'cancelled', 'expired')),
  download_url TEXT,
  download_url_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, revision_id) REFERENCES revisions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, render_task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, approval_id) REFERENCES approvals(workspace_id, id) ON DELETE RESTRICT,
  CHECK ((download_url IS NULL) = (download_url_expires_at IS NULL))
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  tenant_scope TEXT NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE RESTRICT,
  operation_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_scope, operation_scope, idempotency_key),
  CHECK (length(btrim(tenant_scope)) > 0),
  CHECK (length(btrim(operation_scope)) > 0),
  CHECK (length(btrim(idempotency_key)) > 0)
);

ALTER TABLE audit_records
  DROP CONSTRAINT IF EXISTS audit_records_workspace_id_fkey;
ALTER TABLE audit_records
  ADD CONSTRAINT audit_records_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION reject_audit_record_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit records are append-only' USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS audit_records_immutable ON audit_records;
CREATE TRIGGER audit_records_immutable
BEFORE UPDATE OR DELETE ON audit_records
FOR EACH ROW EXECUTE FUNCTION reject_audit_record_mutation();

DROP TRIGGER IF EXISTS audit_records_no_truncate ON audit_records;
CREATE TRIGGER audit_records_no_truncate
BEFORE TRUNCATE ON audit_records
FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_record_mutation();

CREATE INDEX IF NOT EXISTS projects_workspace_page_idx
  ON projects(workspace_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS memberships_user_workspace_idx
  ON workspace_memberships(user_id, workspace_id) INCLUDE (role);
CREATE INDEX IF NOT EXISTS revisions_project_page_idx
  ON revisions(workspace_id, project_id, version DESC, id DESC);
CREATE INDEX IF NOT EXISTS tasks_workspace_page_idx
  ON tasks(workspace_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tasks_queued_claim_idx
  ON tasks(created_at, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS tasks_expired_lease_idx
  ON tasks(lease_expires_at, id) WHERE status = 'in_progress';
CREATE INDEX IF NOT EXISTS tasks_deadline_idx
  ON tasks(deadline_at, id) WHERE status IN ('queued', 'in_progress');
CREATE INDEX IF NOT EXISTS approvals_workspace_revision_idx
  ON approvals(workspace_id, revision_id, render_task_id);
CREATE INDEX IF NOT EXISTS exports_workspace_created_idx
  ON exports(workspace_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_workspace_page_idx
  ON audit_records(workspace_id, created_at DESC, id DESC);
