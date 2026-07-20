-- Durable renderer publication facts. Additive and idempotent so existing
-- deployments can be upgraded without rewriting prior migration files.
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS render_receipt JSONB,
  ADD COLUMN IF NOT EXISTS output_asset_id TEXT,
  ADD COLUMN IF NOT EXISTS output_provenance JSONB;

CREATE TABLE IF NOT EXISTS render_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  revision_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  output_asset_id TEXT NOT NULL,
  provenance JSONB NOT NULL DEFAULT '{}'::jsonb,
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, task_id),
  FOREIGN KEY (workspace_id, revision_id) REFERENCES revisions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, output_asset_id) REFERENCES assets(workspace_id, id) ON DELETE RESTRICT
);

ALTER TABLE exports
  ADD COLUMN IF NOT EXISTS render_receipt_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'exports'::regclass AND conname = 'exports_render_receipt_fkey'
  ) THEN
    ALTER TABLE exports ADD CONSTRAINT exports_render_receipt_fkey
      FOREIGN KEY (workspace_id, render_receipt_id) REFERENCES render_receipts(workspace_id, id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS render_receipts_workspace_revision_idx
  ON render_receipts(workspace_id, revision_id, created_at DESC);
