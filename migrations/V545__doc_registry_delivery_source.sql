-- V545: источник значения «за чей счёт доставка» в реестре документов.
--
-- Причина (Виктория, 04.12.2026: «заполняю заявку, а в реестр переносится не всё»).
--
-- V483 добавила в doc_registry только delivery_payer и delivery_payer_note.
-- Колонки delivery_payer_source в реестре НЕ БЫЛО — она появилась лишь в
-- payment_invoices. Из-за этого:
--   • перенос «заявка → реестр» падал на INSERT с ошибкой 42703
--     «column delivery_payer_source does not exist» (тихо, в catch), и строка
--     реестра НЕ создавалась — счёт оставался без карточки;
--   • UI Doc Hub не мог отличить «распознано ИИ» от «выбрал человек».
--
-- Идемпотентна.

BEGIN;

ALTER TABLE doc_registry
  ADD COLUMN IF NOT EXISTS delivery_payer_source varchar(10);

COMMENT ON COLUMN doc_registry.delivery_payer_source IS
  'Откуда взято значение доставки: ai (распознано из счёта) | manual (выбрал человек). '
  'Синхронно с payment_invoices.delivery_payer_source (V483).';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_doc_registry_delivery_src'
  ) THEN
    ALTER TABLE doc_registry
      ADD CONSTRAINT chk_doc_registry_delivery_src
      CHECK (delivery_payer_source IS NULL OR delivery_payer_source IN ('ai', 'manual'));
  END IF;
END $$;

COMMIT;

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V545__doc_registry_delivery_source', NOW(), 'asgard', 'manual',
       'delivery_payer_source в реестре: без неё перенос доставки из заявки падал и карточка не создавалась'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V545__doc_registry_delivery_source'
);

-- ПРОВЕРКА:
--   SELECT column_name FROM information_schema.columns
--    WHERE table_name='doc_registry' AND column_name LIKE 'delivery%';
--   -- ожидание: delivery_payer, delivery_payer_note, delivery_payer_source, delivery_due_at, delivery_note
