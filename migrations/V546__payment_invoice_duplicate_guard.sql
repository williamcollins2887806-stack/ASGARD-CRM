-- V546: защита от дубля счёта, у которого OCR не распознал номер/дату.
--
-- Причина (04.12.2026, реальный случай): один и тот же счёт «341/116» на
-- 249 264,97 ₽ загрузили дважды — файл назвали «Счет №341_116 от 31.10.26 (1).pdf».
-- На второй копии распознавание не взяло номер и дату (пустые), поэтому
-- проверка «дубль по номеру+сумме+дате» промахнулась: сравнивать было нечего.
--
-- Правило: если у НОВОЙ заявки нет номера или даты, но есть контрагент и сумма,
-- и такая же пара (контрагент + сумма) уже есть у ДРУГОЙ заявки за последние
-- 60 дней — это дубль. 60 дней: счёт живёт в очереди максимум столько,
-- а одинаковые суммы у одного поставщика раз в квартал — уже подозрительно
-- и требует ручной проверки, а не молчаливого создания второй карточки.
--
-- Функция нужна, чтобы один и тот же SQL не копировался в роут и в конвейер.

BEGIN;

CREATE OR REPLACE FUNCTION payment_invoice_find_duplicate(p_id integer)
RETURNS TABLE (dup_id integer, reason text)
LANGUAGE sql
STABLE
AS $$
  WITH me AS (
    SELECT id,
           -- 04.12.2026: OCR режет названия по-разному: у одной заявки
           -- «…Запсиба" в г. Архангельск», у другой «…Запсиба». Точное сравнение
           -- не срабатывает, поэтому сверяем ПЕРВЫЕ ЗНАЧИМЫЕ СЛОВА (≤40 симв.
           -- без кавычек/знаков). Этого достаточно, чтобы отличить одного
           -- контрагента от другого, и не мешает обрезкам.
           left(regexp_replace(lower(trim(COALESCE(supplier_name,''))), '[^a-zа-яё0-9 ]', '', 'g'), 40) AS sup_key,
           COALESCE(amount, 0) AS amt,
           NULLIF(trim(COALESCE(invoice_number,'')), '') AS num
      FROM payment_invoices
     WHERE id = p_id
  )
  SELECT pi.id,
         CASE WHEN me.num IS NOT NULL AND NULLIF(trim(COALESCE(pi.invoice_number,'')),'') IS NOT NULL
              THEN 'same_number' ELSE 'same_supplier_amount' END
    FROM payment_invoices pi, me
   WHERE pi.id <> me.id
     AND pi.status NOT IN ('rejected', 'expired', 'archived')
     AND char_length(me.sup_key) >= 8
     AND abs(COALESCE(pi.amount, 0) - me.amt) < 0.02
     AND pi.created_at > NOW() - interval '60 days'
     AND (
       -- (а) тот же номер счёта
       (me.num IS NOT NULL
         AND lower(trim(COALESCE(pi.invoice_number,''))) = lower(me.num))
       -- (б) номер не распознан: сверяем ключ контрагента (первые слова)
       OR (
         me.num IS NULL
         AND left(regexp_replace(lower(trim(COALESCE(pi.supplier_name,''))),
                                 '[^a-zа-яё0-9 ]', '', 'g'), 40) = me.sup_key
       )
     )
   ORDER BY pi.id DESC
   LIMIT 1
$$;

COMMENT ON FUNCTION payment_invoice_find_duplicate(integer) IS
  '04.12.2026: поиск дубля заявки, когда OCR не распознал номер/дату (случай «счёт 341/116 загружен дважды»).';

COMMIT;

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V546__payment_invoice_duplicate_guard', NOW(), 'asgard', 'manual',
       'Поиск дубля заявки по контрагенту+сумме, когда номер/дата не распознаны'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V546__payment_invoice_duplicate_guard'
);
