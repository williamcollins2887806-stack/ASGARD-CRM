-- Откат V499. supplier_contacts создана в V150 — её не трогаем, только снимаем
-- добавленные V499 колонки и индексы.
DROP TABLE IF EXISTS counterparty_aliases;

DROP INDEX IF EXISTS uq_supplier_contact_email;
DROP INDEX IF EXISTS uq_supplier_contact_phone;
ALTER TABLE supplier_contacts DROP COLUMN IF EXISTS source;

ALTER TABLE suppliers DROP COLUMN IF EXISTS originals_address;
ALTER TABLE suppliers DROP COLUMN IF EXISTS closing_delivery;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_source;
ALTER TABLE suppliers DROP COLUMN IF EXISTS name_aliases;
ALTER TABLE suppliers DROP COLUMN IF EXISTS canonical_name;
