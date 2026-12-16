-- Откат V497: убрать хранение резюме.
--
-- Внимание: откат удаляет загруженные резюме кандидатов. Тексты протоколов
-- (content_json), включая заключение ИИ, остаются нетронутыми.

BEGIN;

ALTER TABLE meeting_protocols
  DROP COLUMN IF EXISTS resume_text,
  DROP COLUMN IF EXISTS resume_json;

COMMIT;
