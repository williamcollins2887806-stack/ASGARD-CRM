-- V563: учёт выданных/возвращённых наличных + платёжный документ как след денег
-- ──────────────────────────────────────────────────────────────────────────────
-- Одиннадцатый L3-аудит (13.12.2026, D-560p).
--
-- 1) `returnCash` печатал деньги: сумма не сверялась ни с выданной, ни с суммой
--    документа, `payment_status` не менялся, блокировки не было. На клоне
--    100 ₽ выдачи превращались в +50 400 ₽ кассы (повторный возврат, возврат
--    больше выданного, 5 параллельных возвратов — все HTTP 200).
--    `issueCash` тоже не сверялся с суммой документа: по счёту на 100 ₽
--    выдавалось 50 000 ₽.
--    Ограничить это кодом нельзя без опоры в схеме — нужен накопительный учёт.
--
-- 2) `payment_doc_id` объявлен признаком денег в `hasPaymentFacts()`, но
--    барьеры защиты документа (`V561`, `V562`, `files.js`, `data.js`) его не
--    проверяли: у счёта, где `payment_doc_id` — единственный след, документ
--    удалялся, FK `ON DELETE SET NULL` молча обнулял ссылку, счёт становился
--    «без денег» и удалялся. Триггеры переписываются: привязка платёжного
--    документа сама по себе запрещает удаление и подмену файла.
--
-- Идемпотентно: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION.

-- ── 1. Накопительный учёт наличных во всех таблицах с payment_status ─────────
DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables tb
        ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
     WHERE c.table_schema = 'public'
       AND c.column_name = 'payment_status'
       AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS cash_issued_amount NUMERIC(14,2) NOT NULL DEFAULT 0',
      t.table_name);
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS cash_returned_amount NUMERIC(14,2) NOT NULL DEFAULT 0',
      t.table_name);
    EXECUTE format(
      'COMMENT ON COLUMN %I.cash_issued_amount IS %L', t.table_name,
      'D-560p: сколько наличных выдано по документу (накопительно). Лимит возврата.');
    EXECUTE format(
      'COMMENT ON COLUMN %I.cash_returned_amount IS %L', t.table_name,
      'D-560p: сколько наличных возвращено в кассу (накопительно). Не больше выданного.');
  END LOOP;
END;
$$;

-- ── 2. Backfill: счета — из журнала кассы, заявки на аванс — из issued_amount ─
-- Формат строк журнала: «Выдача по Счёт на оплату #123»,
-- «Возврат по Счёт на оплату #123: причина». Привязка по полному префиксу,
-- иначе `#12` совпадёт с `#123`.
UPDATE payment_invoices pi
   SET cash_issued_amount   = COALESCE(x.issued, 0),
       cash_returned_amount = COALESCE(x.returned, 0)
  FROM (
    SELECT p.id,
           (SELECT -SUM(l.change_amount)
              FROM cash_balance_log l
             WHERE l.change_type = 'cash_issued'
               AND l.description = 'Выдача по Счёт на оплату #' || p.id) AS issued,
           (SELECT SUM(l.change_amount)
              FROM cash_balance_log l
             WHERE l.change_type = 'return'
               AND (l.description = 'Возврат по Счёт на оплату #' || p.id
                    OR l.description LIKE 'Возврат по Счёт на оплату #' || p.id || ':%')) AS returned
      FROM payment_invoices p
  ) x
 WHERE pi.id = x.id
   AND (COALESCE(x.issued, 0) <> 0 OR COALESCE(x.returned, 0) <> 0);

UPDATE cash_requests
   SET cash_issued_amount = COALESCE(issued_amount, 0)
 WHERE COALESCE(issued_amount, 0) <> 0
   AND cash_issued_amount = 0;

-- ── 3. Барьер документа: payment_doc_id сам по себе = след денег ─────────────
CREATE OR REPLACE FUNCTION guard_paid_payment_document() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ref_id INTEGER;
  ref_pp TEXT;
  ref_state TEXT;
BEGIN
  /* D-560p: раньше условие было «оплачен / есть ПП / дата ПП / файл ПП».
     `payment_doc_id` в списке отсутствовал, хотя `hasPaymentFacts()` считает
     его признаком денег. Документ, на который ссылается счёт как на платёжный,
     и есть след платежа — удалять его нельзя при любом статусе счёта. */
  SELECT pi.id, pi.pp_number, COALESCE(NULLIF(pi.payment_status, ''), pi.status, '')
    INTO ref_id, ref_pp, ref_state
    FROM payment_invoices pi
   WHERE pi.payment_doc_id = OLD.id
   LIMIT 1;

  IF ref_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Документ % привязан к счёту #% как платёжный (состояние: %). Удаление стёрло бы след платежа. Сначала отвяжите документ или сторнируйте платёж.',
      OLD.id, ref_id, COALESCE(ref_state, 'без статуса')
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_paid_payment_document ON documents;
CREATE TRIGGER trg_guard_paid_payment_document
  BEFORE DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION guard_paid_payment_document();

CREATE OR REPLACE FUNCTION guard_paid_payment_document_update() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ref_id INTEGER;
  ref_pp TEXT;
BEGIN
  IF COALESCE(NEW.filename, '') = COALESCE(OLD.filename, '')
     AND COALESCE(NEW.download_url, '') = COALESCE(OLD.download_url, '') THEN
    RETURN NEW;
  END IF;

  SELECT pi.id, pi.pp_number
    INTO ref_id, ref_pp
    FROM payment_invoices pi
   WHERE pi.payment_doc_id = OLD.id
   LIMIT 1;

  IF ref_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Документ % привязан к счёту #% как платёжный (ПП: %). Подмена файла стёрла бы след платежа. Сначала отвяжите документ или сторнируйте платёж.',
      OLD.id, ref_id, COALESCE(NULLIF(ref_pp, ''), 'нет номера')
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_paid_payment_document_update ON documents;
CREATE TRIGGER trg_guard_paid_payment_document_update
  BEFORE UPDATE OF filename, download_url ON documents
  FOR EACH ROW EXECUTE FUNCTION guard_paid_payment_document_update();

COMMENT ON FUNCTION guard_paid_payment_document() IS
  'D-560p: нельзя удалить документ, привязанный к счёту как платёжный (payment_doc_id).';
COMMENT ON FUNCTION guard_paid_payment_document_update() IS
  'D-560p: нельзя подменить файл платёжного документа (payment_doc_id).';
