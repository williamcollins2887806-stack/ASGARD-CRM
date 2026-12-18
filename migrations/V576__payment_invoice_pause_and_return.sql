-- V573: пауза инициатора, возврат инициатором, связь подмены счетов
-- Пауза — флаг поверх статуса (CHECK chk_pi_status_v554 не трогаем).
BEGIN;

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paused_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS initiator_return_reason TEXT,
  ADD COLUMN IF NOT EXISTS initiator_returned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS replaced_by_invoice_id INTEGER,
  ADD COLUMN IF NOT EXISTS replaces_invoice_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_payment_invoices_pause
  ON payment_invoices (pause_reason)
  WHERE pause_reason IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_invoices_replaced_by
  ON payment_invoices (replaced_by_invoice_id)
  WHERE replaced_by_invoice_id IS NOT NULL;

COMMIT;
