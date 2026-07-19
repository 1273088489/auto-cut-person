BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM approvals) OR EXISTS (SELECT 1 FROM exports) THEN
    RAISE EXCEPTION 'refusing to rollback revision approval gate with approval/export facts';
  END IF;
END $$;

DROP INDEX IF EXISTS approvals_decided_by_subject_idx;
DROP INDEX IF EXISTS approvals_active_exact_idx;
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_state_check;
ALTER TABLE approvals
  ADD CONSTRAINT approvals_state_check CHECK (state IN ('approved', 'revoked'));
ALTER TABLE approvals DROP COLUMN IF EXISTS decided_by_subject_id;

DO $$
BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations
    WHERE name = '005_revision_approval_gate.sql';
  END IF;
END $$;

COMMIT;
