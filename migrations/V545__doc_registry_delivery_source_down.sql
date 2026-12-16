-- Откат V545: источник доставки в реестре.
ALTER TABLE doc_registry DROP CONSTRAINT IF EXISTS chk_doc_registry_delivery_src;
ALTER TABLE doc_registry DROP COLUMN IF EXISTS delivery_payer_source;
DELETE FROM migrations WHERE name = 'V545__doc_registry_delivery_source';
