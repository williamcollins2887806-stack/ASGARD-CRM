-- ══════════════════════════════════════════════════════════════════════════════
-- V568b: дубль-гард не должен считать ЧАСТИ одного счёта дублями (D-577)
-- ══════════════════════════════════════════════════════════════════════════════
-- V546 (04.12.2026) закрывал реальный случай: один и тот же счёт «341/116»
-- загрузили дважды, и в реестре появилась ВТОРАЯ карточка на те же деньги.
-- Функция сверяет пару «контрагент + сумма» и номер счёта.
--
-- D-577 (16.12.2026, заказчик): тот же механизм запрещал ЗАКОННУЮ операцию —
-- завести счёт, у которого платят частями, второй записью. Аделина не могла
-- повторно загрузить счёт № 136 именно поэтому.
--
-- Теперь новая модель: части живут в ОДНОЙ карточке (payment_schedule +
-- журнал payment_invoice_payments), повторная загрузка не нужна. Но защита
-- от настоящего дубля остаётся — поэтому меняем не «отключить», а «отличать»:
--
--   1) если у НОВОЙ заявки есть график частей — дублем не считаем: это
--      документ, который платят частями;
--   2) если у СУЩЕСТВУЮЩЕЙ заявки есть такой график — тоже не дубль;
--   3) всё остальное — как было в V546, без ослабления.

BEGIN;

CREATE OR REPLACE FUNCTION payment_invoice_find_duplicate(p_id integer)
RETURNS TABLE (dup_id integer, reason text)
LANGUAGE sql
STABLE
AS $$
  WITH me AS (
    SELECT id,
           left(regexp_replace(lower(trim(COALESCE(supplier_name,''))), '[^a-zа-яё0-9 ]', '', 'g'), 40) AS sup_key,
           COALESCE(amount, 0) AS amt,
           NULLIF(trim(COALESCE(invoice_number,'')), '') AS num,
           (COALESCE(payment_kind,'') = 'partial'
            AND COALESCE(jsonb_array_length(
                  CASE WHEN jsonb_typeof(payment_schedule) = 'array'
                       THEN payment_schedule ELSE '[]'::jsonb END), 0) >= 2) AS is_parts
      FROM payment_invoices
     WHERE id = p_id
  )
  SELECT pi.id,
         CASE WHEN me.num IS NOT NULL AND NULLIF(trim(COALESCE(pi.invoice_number,'')),'') IS NOT NULL
              THEN 'same_number' ELSE 'same_supplier_amount' END
    FROM payment_invoices pi, me
   WHERE pi.id <> me.id
     AND pi.status NOT IN ('rejected', 'expired', 'archived')
     AND me.is_parts = false
     AND NOT (COALESCE(pi.payment_kind,'') = 'partial'
              AND COALESCE(jsonb_array_length(
                    CASE WHEN jsonb_typeof(pi.payment_schedule) = 'array'
                         THEN pi.payment_schedule ELSE '[]'::jsonb END), 0) >= 2)
     AND char_length(me.sup_key) >= 8
     AND abs(COALESCE(pi.amount, 0) - me.amt) < 0.02
     AND pi.created_at > NOW() - interval '60 days'
     AND (
       (me.num IS NOT NULL
         AND lower(trim(COALESCE(pi.invoice_number,''))) = lower(me.num))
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
  'D-577: поиск дубля заявки. Части одного счёта (payment_kind=partial с графиком) дублями НЕ считаются.';

COMMIT;
