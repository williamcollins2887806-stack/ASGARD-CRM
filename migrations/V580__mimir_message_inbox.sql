-- V580 (D-580, WP5): входящие сообщения беседы во время активного хода.
--
-- Проблема: второй вопрос во время ответа Мимира отбрасывался
-- 409 RUN_IN_PROGRESS, и сообщение РП терялось (как у Руслана 15.12.2026).
-- Теперь сообщения во время хода складываются сюда:
--   mode='steer' — вклиниваются в текущий ход на следующем шаге (как Cursor
--     «Steer without interrupting»);
--   mode='queue' — ждут окончания текущего ответа и обрабатываются следующим
--     ходом в том же SSE-потоке.
-- status: pending → delivered | cancelled.
-- Идемпотентно.

CREATE TABLE IF NOT EXISTS mimir_message_inbox (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL,
  user_id         INTEGER,
  run_id          BIGINT,
  mode            TEXT NOT NULL DEFAULT 'steer' CHECK (mode IN ('steer', 'queue')),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'cancelled')),
  text            TEXT NOT NULL,
  attachments     JSONB,
  message_id      BIGINT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_mimir_inbox_pending
  ON mimir_message_inbox (conversation_id, status, id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_mimir_inbox_created
  ON mimir_message_inbox (created_at)
  WHERE status = 'pending';

COMMENT ON TABLE mimir_message_inbox IS
  'D-580 (WP5): входящие сообщения во время хода Мимира — steer (вклинить) / queue (в очередь).';
COMMENT ON COLUMN mimir_message_inbox.mode IS
  'steer — вклинить в текущий ход на следующем шаге; queue — следующим ходом в том же SSE.';
