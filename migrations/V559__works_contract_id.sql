-- V559: работа → договор (1 договор : N работ), рамочные договоры.
--
-- Раньше связь была contracts.work_id (1:1) — не тянет рамочные.
-- Канон теперь: works.contract_id. contracts.work_id остаётся легаси/подсказкой.

ALTER TABLE works
  ADD COLUMN IF NOT EXISTS contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_works_contract_id
  ON works (contract_id)
  WHERE deleted_at IS NULL AND contract_id IS NOT NULL;

COMMENT ON COLUMN works.contract_id IS
  'Договор из реестра (в т.ч. рамочный). Отсрочка оплаты для графика — из contracts.postpay_*';

ALTER TABLE contracts
  ADD COLUMN IF NOT EXISTS is_framework BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN contracts.is_framework IS
  'Рамочный договор: не на одну позицию, к нему может быть несколько работ';

-- Backfill: старая 1:1 связь contracts.work_id → works.contract_id
UPDATE works w
   SET contract_id = c.id
  FROM contracts c
 WHERE c.work_id = w.id
   AND w.contract_id IS NULL
   AND w.deleted_at IS NULL;

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V559__works_contract_id', NOW(), 'asgard', 'manual',
       'works.contract_id + contracts.is_framework; backfill from contracts.work_id'
WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name = 'V559__works_contract_id');
