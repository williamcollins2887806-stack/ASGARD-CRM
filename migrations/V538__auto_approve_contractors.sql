-- D-549 (01.12.2026, заказчик): счета от отдельных контрагентов уходят
-- бухгалтеру БЕЗ согласования директора.
--
-- Сам список контрагентов живёт в settings (ключ 'auto_approve_contractors'):
-- строк единицы, правятся раз в месяц. Здесь только след на заявке, чтобы
-- директор, бухгалтерия и инициатор видели, ПОЧЕМУ счёт обошёл директора.

BEGIN;

-- Счёт прошёл автосогласование (не был у директора).
ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS auto_approved BOOLEAN NOT NULL DEFAULT false;

-- Почему: 'unlimited' — без ограничений, 'within_limit' — в пределах лимита.
ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS auto_approve_reason TEXT;

-- ИНН и имя контрагента из правила на момент решения. Храним снимок: правило
-- могут поменять или удалить, а объяснение в карточке должно остаться верным.
ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS auto_approve_rule JSONB;

-- Пометка «счёт превысил лимит автосогласования»: { limit, amount, inn, name }.
-- Счёт при этом идёт директору как обычно — это объяснение, а не ошибка.
ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS limit_exceeded_rule JSONB;

-- Дайджест директору «N счетов прошли без вас» выбирает именно такие строки
-- за период, поэтому частичный индекс по флагу, а не по всей таблице.
CREATE INDEX IF NOT EXISTS idx_payment_invoices_auto_approved
  ON payment_invoices(auto_approved, updated_at DESC)
  WHERE auto_approved = true;

COMMENT ON COLUMN payment_invoices.auto_approved IS
  'D-549: счёт ушёл бухгалтеру без согласования директора по правилу settings.auto_approve_contractors';
COMMENT ON COLUMN payment_invoices.auto_approve_reason IS
  'unlimited | within_limit — по какому основанию пропущен директор';
COMMENT ON COLUMN payment_invoices.auto_approve_rule IS
  'Снимок правила на момент решения: {inn, name, limit, unlimited}';
COMMENT ON COLUMN payment_invoices.limit_exceeded_rule IS
  'Счёт превысил лимит автосогласования: {limit, amount, inn, name} — ушёл директору с пометкой';

COMMIT;
