BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM candidate_receipts) THEN
    RAISE EXCEPTION 'refusing to rollback candidate receipts with persisted facts';
  END IF;
END $$;
DROP INDEX IF EXISTS candidate_receipts_workspace_revision_idx;
DROP TABLE IF EXISTS candidate_receipts;
DO $$ BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations WHERE name = '008_candidate_receipts.sql';
  END IF;
END $$;
COMMIT;
