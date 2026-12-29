-- V588: НДС этапа плана поступлений.
-- Сумма этапа work_receipt_plans.amount — ВСЕГДА с НДС (деньги, которые придут на счёт).
-- vat_pct = NULL → ставка берётся из works.vat_pct (канон для работы);
-- vat_pct = 0 → этап без НДС (например, ДС без НДС или возмещение без НДС);
-- vat_pct = 20/22 → своя ставка этапа.
-- Причина (28.12.2026, разбор #424): непонятно, с НДС ли 35 128 782,88 — из-за этого
-- можно было занести остаток БЕЗ НДС и занизить график на 20 %.

ALTER TABLE work_receipt_plans
  ADD COLUMN IF NOT EXISTS vat_pct INTEGER;

COMMENT ON COLUMN work_receipt_plans.vat_pct IS
  'Ставка НДС этапа, %; сумма amount — С НДС. NULL = ставка работы (works.vat_pct), 0 = без НДС';

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V588__work_receipt_plans_vat', NOW(), 'asgard', 'manual',
  'НДС этапа плана поступлений (vat_pct; сумма этапа — с НДС)'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V588__work_receipt_plans_vat'
);
