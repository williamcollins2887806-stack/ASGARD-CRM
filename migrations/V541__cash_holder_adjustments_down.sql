-- V541 down: откат личной корректировки подотчёта и атрибуции кассы.

DROP TABLE IF EXISTS cash_holder_adjustments;

ALTER TABLE cash_balance_log
  DROP COLUMN IF EXISTS counterparty_name,
  DROP COLUMN IF EXISTS counterparty_user_id;

-- Вернуть исходное ограничение. Упадёт, если в таблице остались bucket-заявки
-- с нулевой суммой — их надо почистить вручную (это осознанное решение).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cash_requests WHERE amount = 0) THEN
    RAISE EXCEPTION 'Есть cash_requests с amount = 0 (bucket-заявки). Удалите их перед откатом V541.';
  END IF;
  ALTER TABLE cash_requests DROP CONSTRAINT IF EXISTS cash_requests_amount_check;
  ALTER TABLE cash_requests
    ADD CONSTRAINT cash_requests_amount_check CHECK (amount > 0);
END $$;
