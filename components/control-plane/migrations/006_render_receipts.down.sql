BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM render_receipts) OR EXISTS (SELECT 1 FROM exports WHERE render_receipt_id IS NOT NULL) THEN
    RAISE EXCEPTION 'refusing to rollback render receipts with persisted facts';
  END IF;
END $$;

ALTER TABLE exports DROP CONSTRAINT IF EXISTS exports_render_receipt_fkey;
ALTER TABLE exports DROP COLUMN IF EXISTS render_receipt_id;
DROP INDEX IF EXISTS render_receipts_workspace_revision_idx;
DROP TABLE IF EXISTS render_receipts;
ALTER TABLE tasks DROP COLUMN IF EXISTS render_receipt, DROP COLUMN IF EXISTS output_asset_id, DROP COLUMN IF EXISTS output_provenance;

DO $$
BEGIN
  IF to_regclass('public.control_plane_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.control_plane_schema_migrations WHERE name = '006_render_receipts.sql';
  END IF;
END $$;

COMMIT;
