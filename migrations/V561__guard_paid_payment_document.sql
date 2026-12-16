-- V561: запрет удалять файл, на который ссылается ОПЛАЧЕННЫЙ счёт
-- ──────────────────────────────────────────────────────────────────────────────
-- Находка восьмого L3-аудита (13.12.2026, D-560m).
--
-- `payment_invoices.payment_doc_id` объявлен как `ON DELETE SET NULL`. Штатная
-- кнопка «удалить файл» (`DELETE /api/files/:id`) физически удаляет строку
-- `documents`, и PostgreSQL молча обнуляет платёжную ссылку у счёта, который уже
-- оплачен. На клоне это воспроизведено: после удаления документа у счёта
-- `payment_doc_id`, `pp_number` и `pp_date` становились NULL, а реестр
-- оплаченных начинал показывать «нет ПП» — то есть след платежа терялся
-- законным действием пользователя.
--
-- Менять FK на RESTRICT нельзя: на `payment_doc_id` ссылаются и НЕоплаченные
-- счета (черновики, счета на согласовании), где удаление файла — нормальная
-- операция. Поэтому ограничение ставится триггером и только для счетов с
-- фактическим движением денег.
--
-- Правило одно на весь продукт — те же пять признаков, что в
-- `hasPaymentFacts()` (`src/services/approvalService.js`):
--   payment_status IN ('paid','cash_issued','cash_received','expense_reported')
--   status = 'paid'
--   pp_number / pp_date / pp_file_path заполнены
--
-- Триггер стоит на уровне БД, поэтому закрывает ВСЕ пути удаления документа
-- (`files.js`, `field-logistics.js`, `tkp.js`, `staff-documents.js`,
-- `inbox_applications_ai.js`), а не только кнопку «удалить файл».

CREATE OR REPLACE FUNCTION guard_paid_payment_document() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ref_id INTEGER;
  ref_pp TEXT;
BEGIN
  SELECT pi.id, pi.pp_number
    INTO ref_id, ref_pp
    FROM payment_invoices pi
   WHERE pi.payment_doc_id = OLD.id
     AND (
          COALESCE(pi.payment_status, '') IN
            ('paid', 'cash_issued', 'cash_received', 'expense_reported')
       OR COALESCE(pi.status, '') = 'paid'
       OR COALESCE(pi.pp_number, '') <> ''
       OR pi.pp_date IS NOT NULL
       OR COALESCE(pi.pp_file_path, '') <> ''
     )
   LIMIT 1;

  IF ref_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Документ % привязан к оплаченному счёту #% (ПП: %). Удаление файла стёрло бы след платежа. Сначала сторнируйте платёж.',
      OLD.id, ref_id, COALESCE(ref_pp, 'нет номера')
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_paid_payment_document ON documents;
CREATE TRIGGER trg_guard_paid_payment_document
  BEFORE DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION guard_paid_payment_document();

COMMENT ON FUNCTION guard_paid_payment_document() IS
  'D-560m: не даёт удалить документ, на который ссылается счёт с движением денег (FK payment_doc_id объявлен ON DELETE SET NULL).';
