-- V544 down: откат держательского возврата к привязке по заявке.

DROP INDEX IF EXISTS idx_cash_returns_user_pending;
DROP INDEX IF EXISTS idx_cash_returns_user;

ALTER TABLE cash_returns DROP CONSTRAINT IF EXISTS cash_returns_owner_chk;

-- Откат невозможен, если уже есть возвраты без заявки: request_id NOT NULL
-- их отвергнет. Такой случай требует ручного решения (перенести на заявку).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cash_returns WHERE request_id IS NULL) THEN
    RAISE EXCEPTION 'Есть возвраты без request_id (держательские). Перенесите их на заявку перед откатом V544.';
  END IF;
  ALTER TABLE cash_returns ALTER COLUMN request_id SET NOT NULL;
END $$;

ALTER TABLE cash_returns DROP COLUMN IF EXISTS user_id;
