-- Откат V488
DROP INDEX IF EXISTS idx_ccr_owner_pending;
ALTER TABLE call_client_review
  DROP COLUMN IF EXISTS remind_count,
  DROP COLUMN IF EXISTS due_at,
  DROP COLUMN IF EXISTS owner_user_id;
