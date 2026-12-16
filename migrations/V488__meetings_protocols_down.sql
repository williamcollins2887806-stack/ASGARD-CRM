-- V488 down: откат контура встреч и протоколов.
--
-- Порядок важен: сначала снимаем ссылки с meetings, потом удаляем реестр,
-- потом шаблоны — иначе FK не даст удалить.

BEGIN;

ALTER TABLE meetings DROP COLUMN IF EXISTS protocol_template_id;
ALTER TABLE meetings DROP COLUMN IF EXISTS protocol_id;
DROP INDEX IF EXISTS idx_meetings_protocol;

DROP TABLE IF EXISTS meeting_protocols;
DROP TABLE IF EXISTS protocol_templates;

COMMIT;
