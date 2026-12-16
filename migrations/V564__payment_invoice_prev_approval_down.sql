-- V564 down: убрать след предыдущего согласования.
ALTER TABLE payment_invoices
  DROP COLUMN IF EXISTS prev_dir_approved_by,
  DROP COLUMN IF EXISTS prev_dir_approved_at,
  DROP COLUMN IF EXISTS prev_dir_comment,
  DROP COLUMN IF EXISTS prev_return_comment,
  DROP COLUMN IF EXISTS prev_return_by,
  DROP COLUMN IF EXISTS prev_return_at,
  DROP COLUMN IF EXISTS resubmit_count,
  DROP COLUMN IF EXISTS last_resubmit_at,
  DROP COLUMN IF EXISTS last_resubmit_by;

DROP INDEX IF EXISTS idx_pi_resubmit_count;

DELETE FROM migrations WHERE name = 'V564__payment_invoice_prev_approval';
