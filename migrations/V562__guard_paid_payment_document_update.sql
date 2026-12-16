-- V562: запрет ПОДМЕНЫ файла, на который ссылается оплаченный счёт
-- ──────────────────────────────────────────────────────────────────────────────
-- Находка десятого L3-аудита (13.12.2026, D-560o).
--
-- V561 закрыл удаление документа (`BEFORE DELETE ON documents`), но оставил
-- `UPDATE`. Через generic CRUD `PUT /api/data/documents/:id` переименовывался
-- `filename` — и превью оплаченного счёта начинало отдавать 404 («файл
-- отсутствует на диске») либо ЧУЖОЙ файл, подложенный под тем же путём.
-- Счёт при этом оставался `paid` с той же `payment_doc_id`: доказательство
-- перевода подменено, а учёт этого не видит. Воспроизведено 7 ролями из 8
-- (ADMIN, DIRECTOR_COMM, DIRECTOR_GEN, OFFICE_MANAGER, PM, PROC, TO).
--
-- Правило то же, что в V561, и те же пять признаков факта денег. Меняются
-- только поля, определяющие ФАЙЛ: `filename`, `download_url`. Заметки, теги и
-- прочие метаданные править можно — это не доказательство перевода.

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
      'Документ % привязан к оплаченному счёту #% (ПП: %). Подмена файла стёрла бы след платежа. Сначала сторнируйте платёж.',
      OLD.id, ref_id, COALESCE(ref_pp, 'нет номера')
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_paid_payment_document_update ON documents;
CREATE TRIGGER trg_guard_paid_payment_document_update
  BEFORE UPDATE OF filename, download_url ON documents
  FOR EACH ROW EXECUTE FUNCTION guard_paid_payment_document_update();

COMMENT ON FUNCTION guard_paid_payment_document_update() IS
  'D-560o: не даёт подменить файл (filename/download_url) документа, на который ссылается счёт с движением денег.';
