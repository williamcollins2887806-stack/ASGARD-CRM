-- Откат V498: убрать поля заявки.
ALTER TABLE doc_registry DROP CONSTRAINT IF EXISTS doc_registry_request_linked_doc_fk;
DROP INDEX IF EXISTS idx_registry_request_link;
DROP INDEX IF EXISTS idx_registry_package_type;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS request_linked_doc_id;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS request_period;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS request_terms;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS request_route;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS request_kind;
