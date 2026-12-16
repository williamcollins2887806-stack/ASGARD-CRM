-- V501__mimir_summary_and_chat_runs.sql
--
-- Две вещи для агента Мимира в ЧАТЕ (не путать с conductor'ом).
--
-- 1. `mimir_conversations.summary` — резюме диалога после сжатия контекста.
--    Зачем в БД, а не в памяти: агент работает долго (десятки сообщений,
--    десятки tool-calls), контекст 1M не резиновый. Когда история превышает
--    65% бюджета, старые сообщения сводятся в резюме. Если хранить его в
--    памяти процесса, рестарт сервиса (деплой, падение) сотрёт память агента
--    о начале разговора, и он начнёт с нуля, повторяя уже сделанное.
--
--    `summary_upto_message_id` — докуда свёрнуто, чтобы не суммировать
--    повторно уже сжатое.
--
-- 2. `mimir_chat_runs` — состояние прогона агента в чате.
--    ВАЖНО: таблица `mimir_agent_runs` УЖЕ СУЩЕСТВУЕТ и принадлежит
--    conductor-контуру (id, conductor_run_id, agent_name, cost_rub, ...).
--    Писать туда состояние чат-прогона нельзя: разные смыслы, разные поля,
--    и чужая аналитика по стоимости агентов сломается. Поэтому своя таблица
--    с явным именем `mimir_chat_runs`.
--
--    Требование РП: «если деплой или рестарт — он не должен упасть, как
--    восстановилось, продолжил работу там где остановился».
--
-- Идемпотентно: IF NOT EXISTS везде.

ALTER TABLE mimir_conversations
  ADD COLUMN IF NOT EXISTS summary TEXT;

ALTER TABLE mimir_conversations
  ADD COLUMN IF NOT EXISTS summary_upto_message_id BIGINT;

ALTER TABLE mimir_conversations
  ADD COLUMN IF NOT EXISTS compact_count INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN mimir_conversations.summary IS
  'Резюме диалога после сжатия контекста. В БД, чтобы переживать рестарт сервиса.';
COMMENT ON COLUMN mimir_conversations.summary_upto_message_id IS
  'До какого mimir_messages.id свёрнуто в summary. Предотвращает повторное суммирование.';
COMMENT ON COLUMN mimir_conversations.compact_count IS
  'Сколько раз сжимали. Больше 5 — диалог слишком длинный, предложить новый чат.';

CREATE TABLE IF NOT EXISTS mimir_chat_runs (
  id                 BIGSERIAL PRIMARY KEY,
  conversation_id    BIGINT NOT NULL,
  user_id            INTEGER NOT NULL,
  tender_id          INTEGER,
  pre_tender_id      INTEGER,

  -- Где остановились: номер шага цикла агента.
  step               INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'running',

  -- Отложенный инструмент, ждущий кнопки РП. Без этого рестарт потерял бы,
  -- что именно подтверждается, и карточка в чате осталась бы мёртвой.
  pending_tool       TEXT,
  pending_args       JSONB,
  pending_confirm_id TEXT,

  -- Идемпотентность: повтор того же write-инструмента с теми же аргументами
  -- не должен создать второй ТКП или второе письмо.
  last_tool          TEXT,
  last_args_hash     TEXT,

  -- Восстановление после падения: pid живого процесса + время старта.
  -- isStale по pid — как в analyze-job.js.
  pid                INTEGER,
  started_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at        TIMESTAMPTZ,

  error_text         TEXT
);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_runs_running
  ON mimir_chat_runs (status, updated_at DESC)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_mimir_chat_runs_conv
  ON mimir_chat_runs (conversation_id, id DESC);

COMMENT ON TABLE mimir_chat_runs IS
  'Прогоны агента Мимира в чате. Sweeper при старте находит running и продолжает с шага. Не путать с mimir_agent_runs (conductor).';
