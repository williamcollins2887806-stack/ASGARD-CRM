-- DOWN V559
UPDATE works SET contract_id = NULL WHERE contract_id IS NOT NULL;
DROP INDEX IF EXISTS idx_works_contract_id;
ALTER TABLE works DROP COLUMN IF EXISTS contract_id;
ALTER TABLE contracts DROP COLUMN IF EXISTS is_framework;
DELETE FROM migrations WHERE name = 'V559__works_contract_id';
