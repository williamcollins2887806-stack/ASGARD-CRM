-- V555: график поступлений от контрагентов (дебиторка).
-- Отсрочка на договоре; ожидаемая оплата на акте; prelim до подписания.

ALTER TABLE contracts
  ADD COLUMN IF NOT EXISTS postpay_days INTEGER,
  ADD COLUMN IF NOT EXISTS postpay_day_type TEXT NOT NULL DEFAULT 'calendar';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'contracts_postpay_day_type_check'
  ) THEN
    ALTER TABLE contracts
      ADD CONSTRAINT contracts_postpay_day_type_check
      CHECK (postpay_day_type IS NULL OR postpay_day_type IN ('calendar', 'work'));
  END IF;
END $$;

COMMENT ON COLUMN contracts.postpay_days IS
  'Отсрочка оплаты после подписания акта (число дней). NULL = брать с работы / вручную.';
COMMENT ON COLUMN contracts.postpay_day_type IS
  'calendar = календарные дни; work = рабочие дни.';

ALTER TABLE acts
  ADD COLUMN IF NOT EXISTS expected_payment_date DATE,
  ADD COLUMN IF NOT EXISTS due_is_preliminary BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS expected_amount NUMERIC(15, 2),
  ADD COLUMN IF NOT EXISTS contract_id INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'acts_contract_id_fkey'
  ) THEN
    ALTER TABLE acts
      ADD CONSTRAINT acts_contract_id_fkey
      FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE SET NULL;
  END IF;
END $$;

COMMENT ON COLUMN acts.expected_payment_date IS
  'Зафиксированный срок оплаты после подтверждения подписания. До подписи — NULL, UI считает prelim.';
COMMENT ON COLUMN acts.due_is_preliminary IS
  'TRUE пока акт не подписан / срок не подтверждён — на графике дата = сегодня + отсрочка.';
COMMENT ON COLUMN acts.expected_amount IS
  'Сумма к ожиданию (может отличаться от total_amount после правки в модалке подписания).';
COMMENT ON COLUMN acts.contract_id IS
  'Явная привязка к договору для отсрочки; иначе ищем через work_id / ИНН.';

CREATE INDEX IF NOT EXISTS idx_acts_expected_payment_date
  ON acts (expected_payment_date)
  WHERE expected_payment_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_acts_due_preliminary
  ON acts (due_is_preliminary)
  WHERE due_is_preliminary = TRUE AND COALESCE(status, '') NOT IN ('paid', 'cancelled');

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V555__inflow_schedule', NOW(), 'asgard', 'manual',
  'Отсрочка на contracts + expected payment на acts для графика поступлений'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V555__inflow_schedule'
);
