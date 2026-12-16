-- Откат V489
DROP INDEX IF EXISTS notifications_dedup_key_uniq;
DROP INDEX IF EXISTS idx_ccr_owner_status;
