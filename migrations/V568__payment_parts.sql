-- ══════════════════════════════════════════════════════════════════════════════
-- V568: счёт, оплаченный частями, — ОДНА строка реестра (D-577, 16.12.2026)
-- ══════════════════════════════════════════════════════════════════════════════
-- Заказчик: «чтобы в реестре документов была одна строка». Сценарий Аделины:
-- счёт № 136 на 741 150 ₽ платят двумя частями по 50 %, второй раз завести счёт
-- нельзя (дубль-гард), бухгалтерии нужен остаток и напоминание.
--
-- Раньше «оплачено» было БИНАРНЫМ: doc_registry.pay_status = 'paid'/'wait'.
-- Частей не существовало, платёжка на заявку была одна, `uq_pi_doc_registry`
-- заставлял заводить вторую строку реестра — так на проде и появились
-- #2375 + #2494 и заявки #481 + #646 (сделано руками 16.12.2026).
--
-- Теперь оплата — это ЖУРНАЛ: сколько заплатили по каждому этапу графика.
-- График уже есть в схеме (doc_registry.payment_kind='partial' +
-- payment_schedule, V394/V544) — его читают светофор (nextScheduleDue),
-- ОБС-письмо (suggestPaymentTerms) и график оплат. Добавляем только то,
-- чего не хватало: факт платежа по этапу и остаток.
--
-- Идемпотентно: IF NOT EXISTS по всем объектам.

BEGIN;

-- ── 1. Журнал платежей по этапам ─────────────────────────────────────────────
-- Почему отдельная таблица, а не колонки в payment_invoices: платёжка на заявку
-- одна (pp_number/pp_date/pp_file_path), и вторая оплата затирала бы след
-- первой — ровно класс D-560l, где пустой комментарий стирал причину возврата.
CREATE TABLE IF NOT EXISTS payment_invoice_payments (
  id                SERIAL PRIMARY KEY,
  payment_invoice_id INTEGER NOT NULL REFERENCES payment_invoices(id) ON DELETE CASCADE,
  -- Номер этапа в payment_schedule (0-based), как он лежит в JSON.
  part_no           INTEGER NOT NULL,
  amount            NUMERIC(14,2) NOT NULL,
  pp_number         VARCHAR(40),
  pp_date           DATE,
  pp_file_path      TEXT,
  pp_file_name      TEXT,
  payment_doc_id    INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  payment_method    VARCHAR(20) NOT NULL DEFAULT 'bank_transfer',
  comment           TEXT,
  paid_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  paid_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  /* Один этап оплачивается один раз. Повторная оплата того же этапа — не
     «ещё один платёж», а ошибка: бухгалтерия получит 409 и разберётся. */
  CONSTRAINT uq_pip_part UNIQUE (payment_invoice_id, part_no),
  CONSTRAINT chk_pip_amount CHECK (amount > 0)
);

COMMENT ON TABLE payment_invoice_payments IS
  'D-577: платежи по частям счёта. Один этап payment_schedule — одна строка; сумма частей = сумма счёта.';

CREATE INDEX IF NOT EXISTS idx_pip_pay ON payment_invoice_payments (payment_invoice_id);
CREATE INDEX IF NOT EXISTS idx_pip_doc ON payment_invoice_payments (payment_doc_id)
  WHERE payment_doc_id IS NOT NULL;

-- ── 2. Остаток и оплаченная сумма в реестре ──────────────────────────────────
-- Храним денормализовано: список реестра, фасеты и акты сверки считают суммы
-- на SQL, и подзапрос по журналу в каждый из них — лишняя нагрузка на список
-- из 2600+ строк. Значение пересчитывается триггером (ниже), а не «надеждой».
ALTER TABLE doc_registry
  ADD COLUMN IF NOT EXISTS paid_amount   NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS remain_amount NUMERIC(14,2);

COMMENT ON COLUMN doc_registry.paid_amount IS
  'D-577: сколько фактически оплачено по документу (сумма журнала платежей).';
COMMENT ON COLUMN doc_registry.remain_amount IS
  'D-577: остаток к оплате = amount_gross - paid_amount. Denormalized, считает триггер.';

-- Backfill: у оплаченных документов оплачено = сумма документа (истории частей нет).
UPDATE doc_registry
   SET paid_amount = CASE WHEN COALESCE(pay_status,'') IN ('paid','n_a')
                          THEN COALESCE(amount_gross, 0) ELSE COALESCE(paid_amount, 0) END,
       remain_amount = CASE WHEN COALESCE(pay_status,'') IN ('paid','n_a') THEN 0
                            ELSE COALESCE(amount_gross, 0) - COALESCE(paid_amount, 0) END
 WHERE remain_amount IS NULL;

UPDATE doc_registry
   SET remain_amount = COALESCE(amount_gross, 0) - COALESCE(paid_amount, 0)
 WHERE remain_amount IS NULL;

-- ── 3. Допустимые значения pay_status ────────────────────────────────────────
-- Добавляем 'partial' (оплачено частично). CHECK на колонке в схеме НЕ стояло,
-- поэтому расширяем через COMMENT: значение читается как строка, ломать
-- существующие ('paid','wait','none','n_a','overdue','approved_by_dir') нельзя.
COMMENT ON COLUMN doc_registry.pay_status IS
  'Статус оплаты: none|wait|approved_by_dir|partial|paid|overdue|n_a. '
  'D-577: partial — оплачено частично, остаток в remain_amount.';

CREATE INDEX IF NOT EXISTS idx_doc_registry_partial
  ON doc_registry (pay_status)
  WHERE pay_status = 'partial';

-- ── 4. Пересчёт paid_amount/remain_amount по журналу ─────────────────────────
-- Один источник истины — журнал. Триггер ставит и pay_status:
--   оплачено 0            → 'wait'    (остаток = вся сумма);
--   0 < оплачено < сумма   → 'partial' (остаток виден);
--   оплачено >= сумма      → 'paid', remain_amount = 0.
-- Не трогаем 'n_a' (закрывающие не требуют оплаты) и 'overdue' (это метка UI
-- поверх факта, её ставит не триггер).
CREATE OR REPLACE FUNCTION sync_doc_payment_totals() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  _pay_id INTEGER;
  _doc_id INTEGER;
  _paid   NUMERIC(14,2);
  _gross  NUMERIC(14,2);
BEGIN
  _pay_id := COALESCE(NEW.payment_invoice_id, OLD.payment_invoice_id);

  SELECT COALESCE(SUM(p.amount), 0) INTO _paid
    FROM payment_invoice_payments p
   WHERE p.payment_invoice_id = _pay_id;

  /* Строку реестра ищем по штатной связи payment_invoices.doc_registry_id
     (её держит uq_pi_doc_registry). Пока связь не проставлена (черновик),
     обновлять нечего — вернёмся на следующем платеже. */
  SELECT d.id, COALESCE(d.amount_gross, 0) INTO _doc_id, _gross
    FROM doc_registry d
    JOIN payment_invoices pi ON pi.doc_registry_id = d.id
   WHERE pi.id = _pay_id AND d.deleted_at IS NULL
   LIMIT 1;

  IF _doc_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  UPDATE doc_registry SET
    paid_amount = _paid,
    remain_amount = GREATEST(_gross - _paid, 0),
    pay_status = CASE
      WHEN COALESCE(pay_status,'') IN ('n_a') THEN pay_status
      WHEN _paid <= 0 THEN 'wait'
      WHEN _paid + 0.01 < _gross THEN 'partial'
      ELSE 'paid'
    END,
    updated_at = NOW()
  WHERE id = _doc_id;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_doc_payment_totals ON payment_invoice_payments;
CREATE TRIGGER trg_sync_doc_payment_totals
  AFTER INSERT OR UPDATE OR DELETE ON payment_invoice_payments
  FOR EACH ROW EXECUTE FUNCTION sync_doc_payment_totals();

COMMENT ON FUNCTION sync_doc_payment_totals() IS
  'D-577: пересчёт doc_registry.paid_amount/remain_amount/pay_status по журналу платежей.';

-- ── 5. Барьер документа: платёжку по части нельзя удалить/подменить ──────────
-- V561/V562/V563 закрывали payment_invoices.payment_doc_id. Теперь платёжка
-- может жить только в журнале (первая часть оплачена, вторая — нет), и удаление
-- файла стёрло бы доказательство перевода.
CREATE OR REPLACE FUNCTION guard_paid_part_document() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ref_id INTEGER;
BEGIN
  SELECT p.payment_invoice_id INTO ref_id
    FROM payment_invoice_payments p
   WHERE p.payment_doc_id = OLD.id
   LIMIT 1;

  IF ref_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Документ % привязан к платежу по части счёта #% как платёжный. Удаление стёрло бы след перевода. Сначала сторнируйте платёж.',
      OLD.id, ref_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_paid_part_document ON documents;
CREATE TRIGGER trg_guard_paid_part_document
  BEFORE DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION guard_paid_part_document();

COMMENT ON FUNCTION guard_paid_part_document() IS
  'D-577: нельзя удалить документ, привязанный к платежу по части счёта.';

COMMIT;
