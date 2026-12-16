-- V535: решение директора по способу оплаты и комментарий для бухгалтерии.
--
-- Заказчик 30.11.2026: «когда директор нажимает согласовать, его спросят:
-- платим через ОБС или с РС, и поле комментарий. Комментарий видит бухгалтер».
--
-- Зачем отдельные колонки, а не существующие:
--   • dir_comment — причина возврата/отказа (уходит инициатору). Смешивать с
--     сообщением для бухгалтерии нельзя: инициатор увидит служебное, бухгалтер
--     — причину возврата.
--   • payment_source — фактический контур карточки, его меняет бухгалтерия.
--     Нам нужно отдельно помнить, ЧТО РЕШИЛ ДИРЕКТОР: инициатор мог поставить
--     ОБС, директор — отменить; после согласования ответ «через ОБС / с РС»
--     должен быть явно зафиксирован с автором и временем.

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS dir_payment_source text;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS dir_note text;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS dir_decided_at timestamptz;

COMMENT ON COLUMN payment_invoices.dir_payment_source IS
  'Способ оплаты, выбранный ДИРЕКТОРОМ при согласовании: obs | regular. null — не решал (старые заявки).';
COMMENT ON COLUMN payment_invoices.dir_note IS
  'Комментарий директора для бухгалтерии. Виден в очереди оплаты и карточке.';
COMMENT ON COLUMN payment_invoices.dir_decided_at IS
  'Когда директор принял решение (согласовал с выбором способа оплаты).';

-- Контроль значений: только два контура.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_dir_payment_source'
  ) THEN
    ALTER TABLE payment_invoices
      ADD CONSTRAINT chk_pi_dir_payment_source
      CHECK (dir_payment_source IS NULL OR dir_payment_source IN ('obs', 'regular'));
  END IF;
END $$;

-- Индекс под очередь бухгалтерии с фильтром «директор сказал ОБС».
CREATE INDEX IF NOT EXISTS idx_pi_dir_source
  ON payment_invoices (dir_payment_source)
  WHERE dir_payment_source IS NOT NULL;

-- Инициатор тоже может предложить контур: отдельно от решения директора,
-- чтобы директор видел просьбу и мог её принять или отменить.
ALTER TABLE doc_registry
  ADD COLUMN IF NOT EXISTS initiator_obs_wanted boolean;

COMMENT ON COLUMN doc_registry.initiator_obs_wanted IS
  'Инициатор предложил оплатить через ОБС (галочка в карточке). Директор может оставить или снять.';

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V535__director_payment_decision', NOW(), 'asgard', 'manual',
       'Директор: способ оплаты (ОБС/РС) + комментарий для бухгалтерии; инициатор предлагает ОБС'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V535__director_payment_decision'
);
