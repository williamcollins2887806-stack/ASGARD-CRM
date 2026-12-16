-- Откат V500.
DROP INDEX IF EXISTS idx_registry_sf_requested;
DROP INDEX IF EXISTS idx_registry_closing_request;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS closing_reply_at;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS closing_reply_summary;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS closing_request_id;

DROP TABLE IF EXISTS closing_request_replies;
DROP TABLE IF EXISTS closing_requests;
