-- V533: Повтор OCR при таймауте LibreOffice + счётчик попыток по документу
-- ──────────────────────────────────────────────────────────────────────────
-- Инцидент 28–29.11.2026. Конвертация .doc через LibreOffice уходила в таймаут.
-- Воркер считал это провалом и ставил документу ТЕРМИНАЛЬНЫЙ ocr_status='failed'
-- с пустым текстом. Работа терялась: файл больше не переобрабатывался, пока
-- тендер не попадёт в backfill заново — а если job уже исчерпал попытки, то
-- вообще никогда.
--
-- Теперь таймаут — НЕ приговор: документ уходит в 'retry' (ждёт повторной
-- обработки), счётчик ocr_attempts растёт. Окончательный 'failed' ставится
-- только когда попытки исчерпаны — иначе воркер зациклится на битом .doc и
-- сожжёт CPU (ровно этот сценарий разбирали 23.11.2026, D-«повреждённый .7z»).

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS ocr_attempts INTEGER NOT NULL DEFAULT 0;

-- Пересоздаём CHECK на ocr_status, добавляя 'retry'.
-- Имя авто-констрейнта заранее неизвестно — снимаем ЛЮБОЙ CHECK именно по
-- колонке ocr_status, иначе старый констрейнт отвергнет новый статус.
DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
    WHERE rel.relname = 'documents'
      AND con.contype = 'c'
      AND att.attname = 'ocr_status'
  LOOP
    EXECUTE format('ALTER TABLE documents DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE documents
  ADD CONSTRAINT documents_ocr_status_check
  CHECK (ocr_status IN ('pending','processing','done','failed','skipped','retry'));

-- Быстрый отбор «что повторить»: документы, ждущие повтора после таймаута.
CREATE INDEX IF NOT EXISTS idx_documents_ocr_retry
  ON documents(id)
  WHERE ocr_status = 'retry';

COMMENT ON COLUMN documents.ocr_attempts IS
  'Сколько раз OCR пытался обработать документ (таймауты тоже считаются). Сбрасывается в 0 при успехе.';
COMMENT ON COLUMN documents.ocr_status IS
  'Статус OCR: pending/processing/done/failed/skipped/retry. retry = ждёт повтора после таймаута, не окончательный.';
