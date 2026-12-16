-- V556: тип отсрочки «банковские дни» + акты в карточке договора по contract_id.
-- Банковские ≈ рабочие (пн–пт / производственный календарь), отдельная метка в UI.

ALTER TABLE contracts
  DROP CONSTRAINT IF EXISTS contracts_postpay_day_type_check;

ALTER TABLE contracts
  ADD CONSTRAINT contracts_postpay_day_type_check
  CHECK (
    postpay_day_type IS NULL
    OR postpay_day_type IN ('calendar', 'work', 'banking')
  );

COMMENT ON COLUMN contracts.postpay_day_type IS
  'calendar = календарные; work = рабочие; banking = банковские (как рабочие пн–пт).';

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V556__postpay_banking_days', NOW(), 'asgard', 'manual',
  'postpay_day_type: calendar|work|banking'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V556__postpay_banking_days'
);
