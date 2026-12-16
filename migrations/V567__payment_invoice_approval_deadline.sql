-- ══════════════════════════════════════════════════════════════════════════════
-- V567: Дедлайн согласования и «Срочный счёт» (D-576, 16.12.2026, заказчик)
-- ══════════════════════════════════════════════════════════════════════════════
-- Просьба Вити Баринова:
--   • «счёт с отсрочкой 100 дней, но согласовать его нужно сегодня или до
--     определённой даты» → отдельная дата approval_deadline (НЕ срок оплаты
--     due_date и НЕ технический TTL approval_expires_at);
--   • директор и бухгалтерия видят сначала дату согласования, потом дату оплаты;
--   • сортировка у директора: сначала те, что нужно согласовать быстрее;
--   • инициатор помечает счёт «Срочный» → он первый и с баннером «СРОЧНО!!!!»
--     у директора и бухгалтерии.
--
-- is_urgent — ручной флаг; дополняет существующее initiator_intent='urgent'
-- (V404). Совместимость двусторонняя: при включении ставим оба, чтение
-- учитывает оба (см. src/routes/payment-invoices.js, approver endpoint).
--
-- Идемпотентно: IF NOT EXISTS по всем объектам.

BEGIN;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS approval_deadline DATE,
  ADD COLUMN IF NOT EXISTS is_urgent BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN payment_invoices.approval_deadline IS
  '«Согласовать до» — дата, к которой директор должен согласовать счёт (D-576). Отдельно от срока оплаты due_date';
COMMENT ON COLUMN payment_invoices.is_urgent IS
  'Ручная пометка инициатора «Срочный счёт» — первым в очереди директора/бухгалтерии (D-576)';

CREATE INDEX IF NOT EXISTS idx_payment_invoices_approval_deadline
  ON payment_invoices (approval_deadline)
  WHERE status = 'awaiting_dir' AND approval_deadline IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_invoices_is_urgent
  ON payment_invoices (is_urgent)
  WHERE is_urgent = true;

COMMIT;
