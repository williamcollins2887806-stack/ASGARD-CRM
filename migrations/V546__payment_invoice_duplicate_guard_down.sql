-- Откат V546: функция поиска дубля.
DROP FUNCTION IF EXISTS payment_invoice_find_duplicate(integer);
DELETE FROM migrations WHERE name = 'V546__payment_invoice_duplicate_guard';
