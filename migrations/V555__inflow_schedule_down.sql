DROP INDEX IF EXISTS idx_acts_due_preliminary;
DROP INDEX IF EXISTS idx_acts_expected_payment_date;

ALTER TABLE acts DROP CONSTRAINT IF EXISTS acts_contract_id_fkey;
ALTER TABLE acts
  DROP COLUMN IF EXISTS contract_id,
  DROP COLUMN IF EXISTS expected_amount,
  DROP COLUMN IF EXISTS due_is_preliminary,
  DROP COLUMN IF EXISTS expected_payment_date;

ALTER TABLE contracts DROP CONSTRAINT IF EXISTS contracts_postpay_day_type_check;
ALTER TABLE contracts
  DROP COLUMN IF EXISTS postpay_day_type,
  DROP COLUMN IF EXISTS postpay_days;

DELETE FROM migrations WHERE name IN ('V555__inflow_schedule', 'V555__inflow_schedule.sql');
