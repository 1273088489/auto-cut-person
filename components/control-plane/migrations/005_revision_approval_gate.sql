-- Revision approval gate. New revision creation invalidates all prior
-- render/approval/export facts in the same transaction as the revision write.

ALTER TABLE approvals
  ADD COLUMN IF NOT EXISTS decided_by_subject_id TEXT;

ALTER TABLE approvals
  DROP CONSTRAINT IF EXISTS approvals_state_check;
ALTER TABLE approvals
  ADD CONSTRAINT approvals_state_check
    CHECK (state IN ('approved', 'rejected', 'revoked'));

-- Existing approvals without a recorded decision subject cannot satisfy the
-- export gate. Preserve the audit trail but revoke them before enabling the
-- new uniqueness rule.
UPDATE approvals a
SET decided_by_subject_id = ar.actor_user_id
FROM audit_records ar
WHERE ar.workspace_id = a.workspace_id
  AND ar.entity_type = 'approval'
  AND ar.entity_id = a.id
  AND ar.action IN ('approval.recorded', 'approval.approved')
  AND a.decided_by_subject_id IS NULL;

UPDATE approvals
SET state = 'revoked'
WHERE state IN ('approved', 'rejected') AND decided_by_subject_id IS NULL;

UPDATE exports e
SET state = 'expired', download_url = NULL, download_url_expires_at = NULL, updated_at = now()
WHERE e.state <> 'expired'
  AND NOT EXISTS (
    SELECT 1 FROM approvals a
    WHERE a.workspace_id = e.workspace_id
      AND a.id = e.approval_id
      AND a.state = 'approved'
      AND a.decided_by_subject_id IS NOT NULL
  );

-- Older releases did not enforce one decision per render. Keep the newest
-- decision and revoke duplicate active rows before creating the partial index.
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY workspace_id, revision_id, render_task_id
    ORDER BY created_at DESC, id DESC
  ) AS position
  FROM approvals
  WHERE state IN ('approved', 'rejected')
)
UPDATE approvals a
SET state = 'revoked'
FROM ranked r
WHERE a.id = r.id AND r.position > 1;

UPDATE exports e
SET state = 'expired', download_url = NULL, download_url_expires_at = NULL, updated_at = now()
WHERE e.state <> 'expired'
  AND NOT EXISTS (
    SELECT 1 FROM approvals a
    WHERE a.workspace_id = e.workspace_id AND a.id = e.approval_id
      AND a.state = 'approved' AND a.decided_by_subject_id IS NOT NULL
  );

CREATE UNIQUE INDEX IF NOT EXISTS approvals_active_exact_idx
  ON approvals(workspace_id, revision_id, render_task_id)
  WHERE state IN ('approved', 'rejected');

CREATE INDEX IF NOT EXISTS approvals_decided_by_subject_idx
  ON approvals(workspace_id, decided_by_subject_id);
