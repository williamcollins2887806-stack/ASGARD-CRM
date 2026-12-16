-- V507: запросы документации по заявке (pre-tender).
--
-- ── Зачем ─────────────────────────────────────────────────────────────────
-- Запрос документов в личном канбане раньше только менял статус на
-- `need_docs`: письмо никуда не уходило, а тост говорил «Запрос отправлен».
-- Теперь письмо реально отправляется через crm-mailer, и его надо где-то
-- хранить — иначе РП не увидит, что уже просил и когда.
--
-- Таблица общая с тендерами (`tender_doc_requests`), поэтому здесь только
-- nullable-ссылка на заявку: тендер и заявка взаимоисключающие.

ALTER TABLE tender_doc_requests
  ADD COLUMN IF NOT EXISTS pre_tender_id INTEGER
    REFERENCES pre_tender_requests(id) ON DELETE CASCADE;

-- Список прошлых запросов по заявке — «свежие сверху».
CREATE INDEX IF NOT EXISTS idx_tdr_pre_tender_created
  ON tender_doc_requests (pre_tender_id, created_at DESC)
  WHERE pre_tender_id IS NOT NULL;

-- ── Ослабить требование tender_id ────────────────────────────────────────
-- В V506 колонка была NOT NULL: запись без тендера падала. Для заявки
-- tender_id нет, поэтому либо одно, либо другое.
ALTER TABLE tender_doc_requests
  ALTER COLUMN tender_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tdr_target_chk'
  ) THEN
    ALTER TABLE tender_doc_requests
      ADD CONSTRAINT tdr_target_chk
      CHECK (tender_id IS NOT NULL OR pre_tender_id IS NOT NULL);
  END IF;
END $$;

COMMENT ON COLUMN tender_doc_requests.pre_tender_id IS
  'Заявка (личный канбан), если запрос документации сделан по ней, а не по тендеру';
