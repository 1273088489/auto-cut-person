BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM projects WHERE brief IS NOT NULL)
     OR EXISTS (SELECT 1 FROM tasks WHERE operation IS NOT NULL OR effect IS NOT NULL) THEN
    RAISE EXCEPTION 'refusing to rollback project generation facts';
  END IF;
END $$;
DROP INDEX IF EXISTS tasks_workspace_operation_idx;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_generation_fence_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_generation_operation_check;
ALTER TABLE tasks DROP COLUMN IF EXISTS effect, DROP COLUMN IF EXISTS fencing_token,
  DROP COLUMN IF EXISTS revision_version, DROP COLUMN IF EXISTS operation;
ALTER TABLE projects DROP COLUMN IF EXISTS current_revision_version, DROP COLUMN IF EXISTS current_revision_id, DROP COLUMN IF EXISTS brief;
DO $$ BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations WHERE name = '007_project_generation.sql';
  END IF;
END $$;
COMMIT;
