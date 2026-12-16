-- V502 (down): убрать отметки прочтения чатов Мимира.
--
-- Откат удаляет таблицу непрочитанного. Кружки в интерфейсе перестанут
-- работать (список чатов не получит `unread`), история переписки не
-- затрагивается — отметки прочтения к ней не относятся.

BEGIN;

DROP INDEX IF EXISTS mimir_chat_reads_user_idx;
DROP INDEX IF EXISTS mimir_chat_reads_conv_idx;
DROP TABLE IF EXISTS mimir_chat_reads;

COMMIT;
