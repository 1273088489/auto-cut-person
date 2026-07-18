-- Conditional rollback policy for 002_contract_reconciliation.sql.
-- Run only after reviewing a backup; it refuses lossy state conversion.
BEGIN;

LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tasks WHERE status IN ('in_progress', 'expired')) THEN
    RAISE EXCEPTION 'rollback refused: canonical task states are present';
  END IF;
END $$;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_contract_check;
ALTER TABLE tasks
  ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled'));

COMMIT;
