-- V502: отметки прочтения чатов Мимира — кружки непрочитанного.
--
-- ── Зачем (требование РП 18.11.2026) ──────────────────────────────────────
-- «Нужны кружки на чаты, показывающие новые сообщения». В списке чатов не
-- было признака непрочитанного вообще: РП не видел, где появился ответ,
-- пока не открывал каждый чат по очереди.
--
-- ── Почему серверно, а не localStorage ────────────────────────────────────
-- Чаты тендеров и заявок ОБЩИЕ: по одному объекту работают РП, ТО и
-- участники. Факт прочтения — личный (кто прочитал), а сообщения — общие.
-- В localStorage нельзя: на другом устройстве кружки «сбросятся» или,
-- наоборот, покажут прочитанным то, что человек не видел.
--
-- Ключ — пара (пользователь, беседа): каждый читает по-своему.
--
-- ── Почему last_read_message_id, а не счётчик ─────────────────────────────
-- Счётчик «сколько прочитано» рассинхронизируется при удалении/правке
-- сообщений. Идентификатор последнего прочитанного — монотонный и не
-- зависит от количества: новые сообщения строго больше него.
--
-- ── Пустая заглушка не считается ──────────────────────────────────────────
-- При отправке вопроса сервер сразу создаёт строку assistant с пустым
-- `content` (место под ответ). Если её засчитывать, кружок загорится ДО
-- ответа. Поэтому в запросе непрочитанного стоит `length(trim(content)) > 0`.

BEGIN;

CREATE TABLE IF NOT EXISTS mimir_chat_reads (
  user_id               INTEGER NOT NULL,
  conversation_id       INTEGER NOT NULL,
  last_read_message_id  BIGINT  NOT NULL DEFAULT 0,
  last_read_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, conversation_id)
);

-- Быстрый подсчёт непрочитанного по списку бесед: запрос идёт по
-- conversation_id в IN (...) и джойнит отметку пользователя.
CREATE INDEX IF NOT EXISTS mimir_chat_reads_conv_idx
  ON mimir_chat_reads (conversation_id);

CREATE INDEX IF NOT EXISTS mimir_chat_reads_user_idx
  ON mimir_chat_reads (user_id);

COMMENT ON TABLE mimir_chat_reads IS
  'Отметки прочтения чатов Мимира: до какого сообщения дочитал пользователь.';
COMMENT ON COLUMN mimir_chat_reads.last_read_message_id IS
  'id последнего прочитанного сообщения. Непрочитанные — строго больше, с непустым content.';

COMMIT;

-- ── Проверка после наката ─────────────────────────────────────────────────
--   SELECT count(*) FROM mimir_chat_reads;
--   -- Непрочитанные для пользователя 35 в беседе 12:
--   SELECT count(*) FROM mimir_messages m
--     LEFT JOIN mimir_chat_reads r
--       ON r.conversation_id = m.conversation_id AND r.user_id = 35
--    WHERE m.conversation_id = 12 AND m.role = 'assistant'
--      AND m.id > COALESCE(r.last_read_message_id, 0)
--      AND length(trim(m.content)) > 0;
