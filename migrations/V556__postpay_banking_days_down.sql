-- down V556: убрать banking из check (строки banking → work).

UPDATE contracts SET postpay_day_type = 'work'
 WHERE postpay_day_type = 'banking';

ALTER TABLE contracts
  DROP CONSTRAINT IF EXISTS contracts_postpay_day_type_check;

ALTER TABLE contracts
  ADD CONSTRAINT contracts_postpay_day_type_check
  CHECK (
    postpay_day_type IS NULL
    OR postpay_day_type IN ('calendar', 'work')
  );

DELETE FROM migrations WHERE name = 'V556__postpay_banking_days';
