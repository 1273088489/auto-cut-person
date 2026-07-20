-- NXT-015 durable candidate publication receipt. Candidate facts are created
-- only by the fenced task-success transaction.
CREATE TABLE IF NOT EXISTS candidate_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  storyboard_task_id TEXT NOT NULL,
  direction_index INTEGER NOT NULL CHECK (direction_index BETWEEN 0 AND 2),
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, task_id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revision_id) REFERENCES revisions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, asset_id) REFERENCES assets(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, storyboard_task_id) REFERENCES tasks(workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS candidate_receipts_workspace_revision_idx
  ON candidate_receipts(workspace_id, revision_id, created_at DESC);
