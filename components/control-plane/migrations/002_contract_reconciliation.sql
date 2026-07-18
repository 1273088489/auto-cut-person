-- Forward-only contract reconciliation. Never edit 001_control_plane.sql.
-- The lock keeps legacy writes from inserting `running` during the rewrite.
BEGIN;

LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;

UPDATE tasks
SET status = 'in_progress',
    status_reference = jsonb_set(status_reference, '{state}', '"in_progress"'::jsonb, true),
    updated_at = now()
WHERE status = 'running' OR status_reference ->> 'state' = 'running';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_status_contract_check'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_status_contract_check
      CHECK (status IN ('queued', 'in_progress', 'succeeded', 'failed', 'cancelled', 'expired'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'tasks'::regclass AND conname = 'tasks_status_reference_match_check'
  ) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_status_reference_match_check
      CHECK (status_reference ->> 'state' = status);
  END IF;
END $$;

COMMIT;

-- Rollback policy (manual, conditional, and intentionally not automatic):
-- only a dataset with no `in_progress` or `expired` rows can be restored to
-- the legacy five-state constraint. Canonical rows require a backup restore.
