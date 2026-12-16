-- V540: файл платёжного поручения (платёжки) к счёту.
--
-- Дефект (заказчик 02.12.2026): «бухгалтер прикладывает платёжку — счёт не
-- подтверждается, выдаёт ошибку. Без платёжки отмечается».
--
-- Корень: фронт звал `/api/documents/upload`, которого не существует → 404 →
-- исключение ДО вызова pay-bank. Без файла оплата шла нормально.
--
-- После починки клиента файл грузится в `/api/payment-invoices/upload`
-- (каталог `uploads/payment-invoices/`), и путь надо ГДЕ-ТО хранить.
-- Отдельных колонок не было: `payment_doc_id` — это id записи реестра
-- документов, а не путь к файлу. Заводим две колонки:
--   pp_file_path — путь вида `/uploads/payment-invoices/<файл>` (для скачивания)
--   pp_file_name — исходное имя файла (для подписи в истории)
--
-- Файл приватный по смыслу (банковский документ), но каталог
-- `uploads/payment-invoices/` уже раздаётся статикой и используется для сканов
-- самих счетов — отдельный ACL здесь не вводим, чтобы не ломать счёт.

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS pp_file_path text,
  ADD COLUMN IF NOT EXISTS pp_file_name text;

COMMENT ON COLUMN payment_invoices.pp_file_path IS
  'Путь к файлу платёжного поручения (/uploads/payment-invoices/...)';
COMMENT ON COLUMN payment_invoices.pp_file_name IS
  'Исходное имя файла платёжного поручения';
