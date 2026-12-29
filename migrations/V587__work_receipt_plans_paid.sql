-- V587: факт оплаты по этапам плана поступлений.
-- Причина (28.12.2026, работа #424 «НЗНП»): РП не мог отметить приход денег
-- по конкретному этапу плана и увидеть, сколько уже получено / сколько осталось.
-- works.advance_received + works.balance_received остаются агрегатом «получено»;
-- balance_received синхронизируется из paid_amount этапов при сохранении плана.

ALTER TABLE work_receipt_plans
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(15, 2) NOT NULL DEFAULT 0;

ALTER TABLE work_receipt_plans
  ADD COLUMN IF NOT EXISTS paid_date DATE;

COMMENT ON COLUMN work_receipt_plans.paid_amount IS
  'Фактически получено по этапу (с НДС), синхронизируется в works.balance_received';
COMMENT ON COLUMN work_receipt_plans.paid_date IS
  'Фактическая дата оплаты этапа';

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V587__work_receipt_plans_paid', NOW(), 'asgard', 'manual',
  'Факт оплаты по этапам плана поступлений (paid_amount, paid_date)'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V587__work_receipt_plans_paid'
);
