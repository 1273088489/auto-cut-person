-- NXT-015 project brief and generation task facts. This is additive: existing
-- projects and tasks remain readable while new workflow facts are fenced.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS brief JSONB,
  ADD COLUMN IF NOT EXISTS current_revision_id TEXT,
  ADD COLUMN IF NOT EXISTS current_revision_version INTEGER;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS operation TEXT,
  ADD COLUMN IF NOT EXISTS revision_version INTEGER,
  ADD COLUMN IF NOT EXISTS fencing_token INTEGER,
  ADD COLUMN IF NOT EXISTS effect JSONB;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_generation_operation_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_generation_operation_check CHECK (
  operation IS NULL OR operation IN ('description_suggestion', 'storyboard_generation', 'candidate_generation')
);
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_generation_fence_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_generation_fence_check CHECK (
  (operation IS NULL AND revision_version IS NULL AND fencing_token IS NULL)
  OR (operation IS NOT NULL AND revision_version IS NOT NULL AND fencing_token IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS tasks_workspace_operation_idx
  ON tasks(workspace_id, operation, created_at DESC, id DESC) WHERE operation IS NOT NULL;
