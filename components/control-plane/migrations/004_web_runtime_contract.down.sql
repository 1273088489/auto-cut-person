-- Conditional rollback for 004_web_runtime_contract.sql. Refuse to discard
-- upload lifecycle or task projection data once it has been used.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM assets
    WHERE status <> 'ready' OR upload_id IS NOT NULL OR content_type IS NOT NULL
       OR byte_size IS NOT NULL OR etag IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM tasks
    WHERE progress IS NOT NULL OR stages <> '[]'::jsonb
       OR media_asset_id IS NOT NULL OR preview_asset_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'rollback refused: NXT-010 Web runtime data is present';
  END IF;
END $$;

DROP INDEX IF EXISTS tasks_workspace_parent_idx;
DROP INDEX IF EXISTS assets_workspace_status_created_idx;

ALTER TABLE tasks
  DROP CONSTRAINT IF EXISTS tasks_workspace_preview_asset_fkey,
  DROP CONSTRAINT IF EXISTS tasks_workspace_media_asset_fkey,
  DROP CONSTRAINT IF EXISTS tasks_progress_shape_check,
  DROP CONSTRAINT IF EXISTS tasks_stages_shape_check,
  DROP COLUMN IF EXISTS preview_asset_id,
  DROP COLUMN IF EXISTS media_asset_id,
  DROP COLUMN IF EXISTS stages,
  DROP COLUMN IF EXISTS progress;

ALTER TABLE assets
  DROP CONSTRAINT IF EXISTS assets_upload_shape_check,
  DROP CONSTRAINT IF EXISTS assets_byte_size_check,
  DROP CONSTRAINT IF EXISTS assets_status_check,
  DROP CONSTRAINT IF EXISTS assets_workspace_id_key,
  DROP COLUMN IF EXISTS etag,
  DROP COLUMN IF EXISTS byte_size,
  DROP COLUMN IF EXISTS content_type,
  DROP COLUMN IF EXISTS upload_id,
  DROP COLUMN IF EXISTS status;

DO $$
BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations
    WHERE name = '004_web_runtime_contract.sql';
  END IF;
END $$;

COMMIT;
