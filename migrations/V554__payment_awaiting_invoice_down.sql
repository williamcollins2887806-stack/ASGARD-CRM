-- down V554: убрать awaiting_invoice из CHECK (строки со статусом сначала вернуть).
UPDATE payment_invoices
   SET status = 'awaiting_dir', updated_at = NOW()
 WHERE status = 'awaiting_invoice';

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pi_status_v554') THEN
    ALTER TABLE payment_invoices DROP CONSTRAINT chk_pi_status_v554;
  END IF;
END $$;

ALTER TABLE payment_invoices
  ADD CONSTRAINT chk_pi_status_v431
  CHECK (status IN (
    'draft','awaiting_dir','pending_payment','paid','rejected','expired','archived','rework'
  ));
