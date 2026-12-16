-- V544: поля реестра, которых не было в заявке — чтобы счёт падал в реестр ПОЛНЫМ.
--
-- Причина (03.12.2026, жалоба пользователей): «модалка согласования распознаёт
-- счёт, но она не полная по наполнению полей. Очень много информации приходится
-- заполнять уже в реестре документов».
--
-- Проверка прода показала: у строк doc_registry, созданных из заявки, массово
-- пусты payment_due_at, contract_id, dept_code, payment_kind, receive_channel,
-- purpose_*, а скана (original_path_url) нет вовсе. Часть этих полей в
-- `payment_invoices` физически отсутствовала — PATCH молча их отбрасывал.
--
-- Что добавляем (все — по образцу одноимённых колонок doc_registry, чтобы
-- перенос был один-к-одному):
--   • dept_code      — отдел для офисных расходов (V534);
--   • payment_kind   — предоплата / постоплата / частичная (V394);
--   • payment_schedule — график частичной оплаты (V394);
--   • receive_channel — как придут закрывающие: ЭДО / скан / оригинал;
--   • contract_mode / contract_label / contract_date — договор-основание;
--   • purpose_customer / purpose_asgard / purpose_consumables — назначение;
--   • counterparty_email / counterparty_phone — для писем и акта сверки;
--   • initiator_obs_wanted — просьба инициатора оплатить через ОБС (V535).
--
-- Идемпотентна (IF NOT EXISTS), безопасна для повтора и для клона.

BEGIN;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS dept_code           text,
  ADD COLUMN IF NOT EXISTS payment_kind        varchar(12),
  ADD COLUMN IF NOT EXISTS payment_schedule    jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS receive_channel     varchar(64),
  ADD COLUMN IF NOT EXISTS contract_mode       varchar(16) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS contract_label      text,
  ADD COLUMN IF NOT EXISTS contract_date       date,
  ADD COLUMN IF NOT EXISTS purpose_customer    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS purpose_asgard      boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS purpose_consumables boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS counterparty_email  text,
  ADD COLUMN IF NOT EXISTS counterparty_phone  text,
  ADD COLUMN IF NOT EXISTS initiator_obs_wanted boolean;

COMMENT ON COLUMN payment_invoices.dept_code IS
  'Отдел для офисных расходов (office/chancery/tender/pdo/pto/directorate/it/hr/buh/other). Для работ — null.';
COMMENT ON COLUMN payment_invoices.payment_kind IS
  'prepay|postpay|partial — условия оплаты; переносится в doc_registry.payment_kind.';
COMMENT ON COLUMN payment_invoices.payment_schedule IS
  'График частичной оплаты (JSON-массив строк), как doc_registry.payment_schedule.';
COMMENT ON COLUMN payment_invoices.receive_channel IS
  'Способ получения закрывающих: edo|scan|original.';
COMMENT ON COLUMN payment_invoices.contract_mode IS
  'linked|created|once|general|none — как договор-основание задан в заявке.';
COMMENT ON COLUMN payment_invoices.contract_label IS
  'Метка/номер договора, если он не привязан к справочнику (разовая, общая заявка).';
COMMENT ON COLUMN payment_invoices.contract_date IS
  'Дата договора-основания из заявки.';
COMMENT ON COLUMN payment_invoices.purpose_customer IS
  'Назначение расхода: на объект заказчика.';
COMMENT ON COLUMN payment_invoices.purpose_asgard IS
  'Назначение расхода: собственность АСГАРД (объект не нужен).';
COMMENT ON COLUMN payment_invoices.purpose_consumables IS
  'Назначение расхода: расходники (объект не нужен).';
COMMENT ON COLUMN payment_invoices.counterparty_email IS
  'E-mail контрагента из счёта/карточки — для писем и акта сверки.';
COMMENT ON COLUMN payment_invoices.counterparty_phone IS
  'Телефон контрагента из счёта/карточки.';
COMMENT ON COLUMN payment_invoices.initiator_obs_wanted IS
  'Инициатор просит оплатить через ОБС; директор подтверждает или снимает.';

-- Контроль значений: мусор не должен доехать до реестра, где CHECK уже стоит.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_dept_code'
  ) THEN
    ALTER TABLE payment_invoices
      ADD CONSTRAINT chk_pi_dept_code
      CHECK (dept_code IS NULL OR dept_code IN (
        'office', 'chancery', 'tender', 'pdo', 'pto',
        'directorate', 'it', 'hr', 'buh', 'other'
      ));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_payment_kind'
  ) THEN
    ALTER TABLE payment_invoices
      ADD CONSTRAINT chk_pi_payment_kind
      CHECK (payment_kind IS NULL OR payment_kind IN ('prepay', 'postpay', 'partial'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_contract_mode'
  ) THEN
    ALTER TABLE payment_invoices
      ADD CONSTRAINT chk_pi_contract_mode
      CHECK (contract_mode IN ('linked', 'created', 'once', 'general', 'none'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_receive_channel'
  ) THEN
    ALTER TABLE payment_invoices
      ADD CONSTRAINT chk_pi_receive_channel
      CHECK (receive_channel IS NULL OR receive_channel IN ('edo', 'scan', 'original'));
  END IF;
END $$;

COMMIT;

-- Журнал миграций. Колонки: id, name, executed_at, checksum, git_commit,
-- applied_by, source, note.
INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V544__payment_invoice_registry_fields', NOW(), 'asgard', 'manual',
       'Поля реестра в заявке: отдел, условия оплаты, договор, назначение, канал закрывающих, контакты, ОБС'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V544__payment_invoice_registry_fields'
);

-- ПРОВЕРКА:
--   SELECT column_name FROM information_schema.columns
--    WHERE table_name='payment_invoices'
--      AND column_name IN ('dept_code','payment_kind','payment_schedule','receive_channel',
--        'contract_mode','contract_label','contract_date','purpose_customer',
--        'purpose_asgard','purpose_consumables','counterparty_email',
--        'counterparty_phone','initiator_obs_wanted');
--   -- ожидание: 13 строк
