-- Откат V544: поля реестра в заявке.
-- ВНИМАНИЕ: удаляет введённые значения (отдел, условия оплаты, договор и т.д.).
-- Выполнять только если миграцию нужно переиграть вручную.

ALTER TABLE payment_invoices
  DROP CONSTRAINT IF EXISTS chk_pi_dept_code,
  DROP CONSTRAINT IF EXISTS chk_pi_payment_kind,
  DROP CONSTRAINT IF EXISTS chk_pi_contract_mode,
  DROP CONSTRAINT IF EXISTS chk_pi_receive_channel;

ALTER TABLE payment_invoices
  DROP COLUMN IF EXISTS dept_code,
  DROP COLUMN IF EXISTS payment_kind,
  DROP COLUMN IF EXISTS payment_schedule,
  DROP COLUMN IF EXISTS receive_channel,
  DROP COLUMN IF EXISTS contract_mode,
  DROP COLUMN IF EXISTS contract_label,
  DROP COLUMN IF EXISTS contract_date,
  DROP COLUMN IF EXISTS purpose_customer,
  DROP COLUMN IF EXISTS purpose_asgard,
  DROP COLUMN IF EXISTS purpose_consumables,
  DROP COLUMN IF EXISTS counterparty_email,
  DROP COLUMN IF EXISTS counterparty_phone,
  DROP COLUMN IF EXISTS initiator_obs_wanted;

DELETE FROM migrations WHERE name = 'V544__payment_invoice_registry_fields';
