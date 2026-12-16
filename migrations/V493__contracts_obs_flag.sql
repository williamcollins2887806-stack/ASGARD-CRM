-- V493: договоры — единый реестр с пометкой ОБС.
--
-- ЗАДАЧА (заказчик 14.11.2026). «Откуда берутся договора субподряда? Почему
-- их нельзя создать? Где они лежат? У нас есть договора с ГНШ и другие
-- договора с заказчиками — почему их не видно? Резонно сначала выбрать
-- контрагента-заказчика, далее показать все договора с ним, а не хардкодить.
-- Нужна пометка ОБС договор или нет.»
--
-- ПРИЧИНА. Договоры жили в ДВУХ таблицах:
--   • `contracts` — 176 реальных договоров (ГНШ, поставки, заказчики);
--   • `subcontract_agreements` — только 2 строки (КР320п26, КР-433п26).
-- Модалка письма читала только вторую, поэтому «хардкод» из двух пунктов.
--
-- РЕШЕНИЕ. `contracts` становится единственным реестром. ОБС — это ФЛАГ
-- договора, а не отдельная сущность. Лимит существенности остаётся в
-- `subcontract_agreements` (на него завязан doc_registry.subcontract_id и
-- функция subcontract_limit_state), но каждая ОБС-строка реестра теперь
-- ссылается на свою запись лимита через `obs_agreement_id`.
--
-- Идемпотентна.

ALTER TABLE contracts ADD COLUMN IF NOT EXISTS is_obs BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS obs_limit NUMERIC(14,2);
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS obs_agreement_id INTEGER
  REFERENCES subcontract_agreements(id) ON DELETE SET NULL;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_contracts_obs ON contracts (is_obs) WHERE is_obs;
CREATE INDEX IF NOT EXISTS idx_contracts_inn ON contracts (customer_inn);

COMMENT ON COLUMN contracts.is_obs IS
  'V493: договор оплачивается через ОБС (лимит существенности действует).';
COMMENT ON COLUMN contracts.obs_limit IS
  'V493: лимит существенности для ОБС-договора. Зеркало subcontract_agreements.limit_amount.';
COMMENT ON COLUMN contracts.obs_agreement_id IS
  'V493: строка лимита в subcontract_agreements (источник для doc_registry.subcontract_id).';

-- Backfill: связать уже существующие ОБС-договоры с реестром по номеру.
-- Строки contracts для них могли быть созданы раньше (в т.ч. из писем),
-- поэтому сначала обновляем найденные, потом создаём отсутствующие.
UPDATE contracts ct
   SET is_obs = TRUE,
       obs_agreement_id = a.id,
       obs_limit = a.limit_amount
  FROM subcontract_agreements a
 WHERE ct.obs_agreement_id IS NULL
   AND upper(regexp_replace(COALESCE(ct.number, ''), '[^0-9A-Za-zА-Яа-яЁё]', '', 'g'))
     = upper(regexp_replace(COALESCE(a.number, ''), '[^0-9A-Za-zА-Яа-яЁё]', '', 'g'))
   AND ct.start_date IS NOT DISTINCT FROM a.agreement_date;

INSERT INTO contracts (number, type, status, counterparty_name, customer_inn,
                       customer_name, subject, start_date, amount, is_obs,
                       obs_agreement_id, obs_limit, is_active, created_at, updated_at)
SELECT a.number, 'subcontract', 'active',
       COALESCE(a.customer_name, 'ООО «ГСП Ремонт»'), a.customer_inn,
       a.customer_name, 'Договор субподряда (ОБС)',
       a.agreement_date, a.limit_amount, TRUE, a.id, a.limit_amount, a.is_active,
       NOW(), NOW()
  FROM subcontract_agreements a
 WHERE NOT EXISTS (
   SELECT 1 FROM contracts ct WHERE ct.obs_agreement_id = a.id
 );
