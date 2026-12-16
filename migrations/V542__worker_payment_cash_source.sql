-- V542: источник наличных на вкладке «Выплаты»
--
-- Проблема: любая выплата с payment_method=cash + paid_by=РП минусовала
-- подотчёт, хотя СЗ идёт через ReStaff, а «нал с бригады после СЗ» —
-- это не касса РП.
--
-- cash_source:
--   imprest  — РП платит из своего подотчёта (предварительно взял из кассы) → баланс −
--   brigade  — нал не из кассы РП (обнал/сдача СЗ у рабочих, уже переведено и т.п.) → баланс не трогаем
--   NULL     — легаси: считаем как imprest (чтобы не сломать Азот/Хосе)

ALTER TABLE worker_payments
  ADD COLUMN IF NOT EXISTS cash_source text;

ALTER TABLE worker_payments
  DROP CONSTRAINT IF EXISTS chk_wp_cash_source;

ALTER TABLE worker_payments
  ADD CONSTRAINT chk_wp_cash_source
  CHECK (cash_source IS NULL OR cash_source IN ('imprest', 'brigade'));

COMMENT ON COLUMN worker_payments.cash_source IS
  'V542: imprest = из подотчёта РП; brigade = нал не из кассы РП; NULL = легаси (=imprest)';

ALTER TABLE payout_batch_items
  ADD COLUMN IF NOT EXISTS cash_source text;

ALTER TABLE payout_batch_items
  DROP CONSTRAINT IF EXISTS chk_pbi_cash_source;

ALTER TABLE payout_batch_items
  ADD CONSTRAINT chk_pbi_cash_source
  CHECK (cash_source IS NULL OR cash_source IN ('imprest', 'brigade'));

-- Канон is_from_pm_cash: cash минусует подотчёт только при imprest (или NULL-легаси).
-- DROP обязателен: wp.* сдвинул позиции колонок после ADD cash_source.
DROP VIEW IF EXISTS worker_payment_source_v;
CREATE VIEW worker_payment_source_v AS
SELECT wp.*,
  CASE
    WHEN wp.payment_method = 'bank'                                            THEN 'company_bank'
    WHEN wp.payment_method = 'self'                                            THEN 'company_se'
    WHEN wp.payment_method = 'auto'                                            THEN 'auto_fot'
    WHEN wp.paid_by IS NOT NULL AND wp.payment_method IN ('cash','card','transfer')
         AND (wp.payment_method <> 'cash' OR COALESCE(wp.cash_source, 'imprest') = 'imprest')
                                                                               THEN 'pm_cash'
    WHEN wp.paid_by IS NULL AND wp.payment_method IN ('cash','card')
         AND COALESCE(wp.cash_source, 'imprest') = 'imprest'
                                                                               THEN 'pm_cash_legacy'
    WHEN wp.paid_by IS NOT NULL AND wp.payment_method = 'cash'
         AND wp.cash_source = 'brigade'                                        THEN 'other'
    ELSE 'other'
  END AS source_kind,
  CASE
    WHEN wp.payment_method IN ('bank','self','auto')                           THEN false
    WHEN wp.payment_method = 'cash' AND wp.cash_source = 'brigade'             THEN false
    WHEN wp.paid_by IS NOT NULL AND wp.payment_method IN ('cash','card','transfer')
         AND (wp.payment_method <> 'cash' OR COALESCE(wp.cash_source, 'imprest') = 'imprest')
                                                                               THEN true
    WHEN wp.paid_by IS NULL AND wp.payment_method IN ('cash','card')
         AND COALESCE(wp.cash_source, 'imprest') = 'imprest'                   THEN true
    ELSE false
  END AS is_from_pm_cash
FROM worker_payments wp;

COMMENT ON VIEW worker_payment_source_v IS
  'V542: источник денег + cash_source (imprest|brigade). SSoT баланса — src/lib/pm-balance.js.';
