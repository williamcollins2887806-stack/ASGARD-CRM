-- V544: возврат нала из кошелька держателя (D-458, единый контур кассы).
--
-- ЗАЧЕМ. До V544 возврат был привязан к КОНКРЕТНОЙ заявке на аванс:
--   cash_returns.request_id NOT NULL, лимит возврата = остаток по этой заявке.
-- Отсюда и путаница: у человека может быть три заявки и один общий кошелёк,
-- а система требует отчитываться и возвращать по каждой бумаге отдельно.
--
-- ЧТО МЕНЯЕМ. Возврат становится держательским: сумма + человек, без заявки.
--   - request_id становится NULLABLE (легаси-возвраты по заявке продолжают жить);
--   - добавляется user_id — кто вернул деньги;
--   - CHECK гарантирует, что возврат привязан хотя бы к одному из двух.
-- Так в выписке держателя возврат считается ровно один раз:
--   (crt.user_id = holder) OR (crt.user_id IS NULL AND cr.user_id = holder).
--
-- ЛИМИТ по заявке уходит из роутов: сумма возврата проверяется против
-- единого баланса подотчёта (src/lib/pm-balance.js), а не против остатка бумаги.
--
-- ЗНАК В БАЛАНСЕ. Возврат уменьшает кошелёк только после confirmed_at,
-- затем увеличивает сейф компании (cash_balance_log, change_type='return').

ALTER TABLE cash_returns ALTER COLUMN request_id DROP NOT NULL;

ALTER TABLE cash_returns
  ADD COLUMN IF NOT EXISTS user_id integer REFERENCES users(id) ON DELETE RESTRICT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cash_returns_owner_chk'
  ) THEN
    ALTER TABLE cash_returns
      ADD CONSTRAINT cash_returns_owner_chk
      CHECK (request_id IS NOT NULL OR user_id IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cash_returns_user ON cash_returns (user_id);
CREATE INDEX IF NOT EXISTS idx_cash_returns_user_pending
  ON cash_returns (user_id) WHERE confirmed_at IS NULL;

COMMENT ON COLUMN cash_returns.user_id IS
  'Кто вернул наличные в кассу. Заполняется начиная с V544; у легаси-строк NULL, владелец выводится из cash_requests.user_id.';
COMMENT ON COLUMN cash_returns.request_id IS
  'Легаси-привязка к заявке на аванс. С V544 необязательна: возврат живёт на уровне держателя.';
COMMENT ON CONSTRAINT cash_returns_owner_chk ON cash_returns IS
  'Возврат обязан быть привязан либо к держателю (user_id), либо к заявке (request_id).';
