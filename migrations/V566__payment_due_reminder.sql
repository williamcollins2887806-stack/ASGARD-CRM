-- ══════════════════════════════════════════════════════════════════════════════
-- V566: Напоминания о сроках оплаты счетов (D-575, 16.12.2026, заказчик)
-- ══════════════════════════════════════════════════════════════════════════════
-- Крон-напоминатель ИНИЦИАТОРУ счёта: «директор не согласовал к 17:00 дня оплаты»
-- и «согласовано, но бухгалтерия не оплатила». Включается лично сотрудником на
-- странице «Согласование счетов» / «Оплаты».
--
-- 1) Личные настройки — расширяем существующую user_notification_settings (V383),
--    отдельную таблицу не заводим: это те же уведомления того же пользователя.
-- 2) Журнал отправок — добавляем invoice_id + частичный уникальный индекс.
--    doc_reminder_log привязан к doc_registry.doc_id (V394), а нам нужен
--    payment_invoices.id. Уникальность — только там, где invoice_id задан,
--    чтобы не ломать существующие туда-записи reminder-cron.js.
--
-- Идемпотентно: IF NOT EXISTS по всем объектам.

BEGIN;

-- ── 1. Личные настройки напоминаний ─────────────────────────────────────────
ALTER TABLE user_notification_settings
  ADD COLUMN IF NOT EXISTS payment_due_reminder BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS payment_due_email    TEXT,
  ADD COLUMN IF NOT EXISTS payment_due_cc       JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN user_notification_settings.payment_due_reminder IS
  'Вкл/выкл персонального крона напоминаний о сроке оплаты счетов (D-575)';
COMMENT ON COLUMN user_notification_settings.payment_due_email IS
  'Куда присылать напоминания; NULL = users.email';
COMMENT ON COLUMN user_notification_settings.payment_due_cc IS
  'Массив адресов в копию (до 5), JSONB';

-- ── 2. Журнал отправок по счетам ────────────────────────────────────────────
ALTER TABLE doc_reminder_log
  ADD COLUMN IF NOT EXISTS invoice_id INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS uq_doc_reminder_log_invoice
  ON doc_reminder_log (invoice_id, user_id, kind, due_date)
  WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_doc_reminder_log_invoice
  ON doc_reminder_log (invoice_id)
  WHERE invoice_id IS NOT NULL;

COMMENT ON COLUMN doc_reminder_log.invoice_id IS
  'payment_invoices.id для напоминаний о сроке оплаты (D-575); doc_id у них NULL';

COMMIT;
