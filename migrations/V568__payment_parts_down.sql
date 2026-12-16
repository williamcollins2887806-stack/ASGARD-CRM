-- Откат V568 (D-577).
-- ВНИМАНИЕ: удаляет журнал платежей по частям. Перед откатом на проде —
-- снять snapshot и убедиться, что оплаты частей перенесены обратно в заявки.

BEGIN;

DROP TRIGGER IF EXISTS trg_guard_paid_part_document ON documents;
DROP FUNCTION IF EXISTS guard_paid_part_document();

DROP TRIGGER IF EXISTS trg_sync_doc_payment_totals ON payment_invoice_payments;
DROP FUNCTION IF EXISTS sync_doc_payment_totals();

DROP TABLE IF EXISTS payment_invoice_payments;

DROP INDEX IF EXISTS idx_doc_registry_partial;

ALTER TABLE doc_registry
  DROP COLUMN IF EXISTS paid_amount,
  DROP COLUMN IF EXISTS remain_amount;

COMMIT;
