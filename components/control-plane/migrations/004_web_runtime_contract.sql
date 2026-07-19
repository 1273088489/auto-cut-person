-- Durable projections required by the additive NXT-010 Web runtime contract.
-- The migration runner supplies the transaction and serializes startup.

ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ready',
  ADD COLUMN IF NOT EXISTS upload_id TEXT,
  ADD COLUMN IF NOT EXISTS content_type TEXT,
  ADD COLUMN IF NOT EXISTS byte_size BIGINT,
  ADD COLUMN IF NOT EXISTS etag TEXT;

UPDATE assets
SET status = 'pending_upload',
    upload_id = 'upload_' || id,
    content_type = COALESCE(content_type, upload_intent->>'contentType', upload_intent->>'content_type'),
    byte_size = COALESCE(
      byte_size,
      CASE
        WHEN COALESCE(upload_intent->>'byteSize', upload_intent->>'byte_size') ~ '^[0-9]+$'
          THEN COALESCE(upload_intent->>'byteSize', upload_intent->>'byte_size')::bigint
        ELSE NULL
      END
    )
WHERE object_key IS NULL AND upload_intent IS NOT NULL AND status = 'ready';

ALTER TABLE assets
  DROP CONSTRAINT IF EXISTS assets_status_check,
  DROP CONSTRAINT IF EXISTS assets_byte_size_check,
  DROP CONSTRAINT IF EXISTS assets_upload_shape_check;
ALTER TABLE assets
  ADD CONSTRAINT assets_status_check
    CHECK (status IN ('pending_upload', 'uploading', 'ready', 'failed', 'aborted')),
  ADD CONSTRAINT assets_byte_size_check
    CHECK (byte_size IS NULL OR byte_size >= 0),
  ADD CONSTRAINT assets_upload_shape_check
    CHECK (
      (status IN ('pending_upload', 'uploading') AND upload_id IS NOT NULL AND upload_intent IS NOT NULL)
      OR
      (status IN ('ready', 'failed', 'aborted') AND upload_id IS NULL)
    );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assets'::regclass AND conname = 'assets_workspace_id_key'
  ) THEN
    ALTER TABLE assets ADD CONSTRAINT assets_workspace_id_key UNIQUE (workspace_id, id);
  END IF;
END $$;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS progress JSONB,
  ADD COLUMN IF NOT EXISTS stages JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS media_asset_id TEXT,
  ADD COLUMN IF NOT EXISTS preview_asset_id TEXT;

ALTER TABLE tasks
  DROP CONSTRAINT IF EXISTS tasks_progress_shape_check,
  DROP CONSTRAINT IF EXISTS tasks_stages_shape_check;
ALTER TABLE tasks
  ADD CONSTRAINT tasks_progress_shape_check
    CHECK (progress IS NULL OR jsonb_typeof(progress) = 'object'),
  ADD CONSTRAINT tasks_stages_shape_check
    CHECK (jsonb_typeof(stages) = 'array');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_workspace_media_asset_fkey'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_workspace_media_asset_fkey
      FOREIGN KEY (workspace_id, media_asset_id)
      REFERENCES assets(workspace_id, id) ON DELETE SET NULL (media_asset_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_workspace_preview_asset_fkey'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_workspace_preview_asset_fkey
      FOREIGN KEY (workspace_id, preview_asset_id)
      REFERENCES assets(workspace_id, id) ON DELETE SET NULL (preview_asset_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS assets_workspace_status_created_idx
  ON assets(workspace_id, status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tasks_workspace_parent_idx
  ON tasks(workspace_id, parent_task_id, attempt DESC);
