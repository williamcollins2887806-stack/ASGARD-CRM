-- V554: статус awaiting_invoice для согласованной заявки без счёта (V498).
--
-- Директор согласует заявку (сумма/исполнитель) → awaiting_invoice.
-- В бухгалтерию не уходит, пока инициатор не приложит счёт.
-- После аттача счёта статус снова awaiting_dir → после approve → pending_payment.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_status_v431') THEN
    ALTER TABLE payment_invoices DROP CONSTRAINT chk_pi_status_v431;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_status_v554') THEN
    ALTER TABLE payment_invoices DROP CONSTRAINT chk_pi_status_v554;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_invoices_status_check') THEN
    ALTER TABLE payment_invoices DROP CONSTRAINT payment_invoices_status_check;
  END IF;
END $$;

ALTER TABLE payment_invoices
  ADD CONSTRAINT chk_pi_status_v554
  CHECK (status IN (
    'draft',
    'awaiting_dir',
    'awaiting_invoice',
    'pending_payment',
    'paid',
    'rejected',
    'expired',
    'archived',
    'rework'
  ));

COMMENT ON CONSTRAINT chk_pi_status_v554 ON payment_invoices IS
  'V554: awaiting_invoice — заявка согласована директором, ждёт счёт перед оплатой.';
