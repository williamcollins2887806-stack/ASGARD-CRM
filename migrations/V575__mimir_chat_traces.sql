-- V575: трасса прогона чата Мимира — что именно смотрел агент.
--
-- Цель: после вопроса «проанализируй тендер…» инженер/админ видит
-- уровень, шаги, инструменты, заметки и время без чтения сырых логов.
-- Связь с mimir_chat_runs — по run_id (если прогон записан).

CREATE TABLE IF NOT EXISTS mimir_chat_traces (
  id               BIGSERIAL PRIMARY KEY,
  run_id           BIGINT,
  conversation_id  BIGINT NOT NULL,
  user_id          INTEGER NOT NULL,
  level            TEXT NOT NULL DEFAULT 'L1',
  question         TEXT,
  status           TEXT NOT NULL DEFAULT 'running',
  -- running | done | error | interrupted
  iterations       INTEGER NOT NULL DEFAULT 0,
  tool_calls       JSONB NOT NULL DEFAULT '[]'::jsonb,
  checklist        JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes            JSONB NOT NULL DEFAULT '[]'::jsonb,
  findings         JSONB NOT NULL DEFAULT '{}'::jsonb,
  answer_excerpt   TEXT,
  tokens_in        INTEGER,
  tokens_out       INTEGER,
  duration_ms      INTEGER,
  error_text       TEXT,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at      TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_traces_conv
  ON mimir_chat_traces (conversation_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_traces_user
  ON mimir_chat_traces (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_traces_level
  ON mimir_chat_traces (level, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_traces_run
  ON mimir_chat_traces (run_id)
  WHERE run_id IS NOT NULL;

COMMENT ON TABLE mimir_chat_traces IS
  'Трасса хода Мимира: уровень L1/L2/L3, инструменты, чек-лист, заметки, время. Для экрана «Прогоны Мимира».';
COMMENT ON COLUMN mimir_chat_traces.tool_calls IS
  'Массив {name, ok, ms, args_brief, result_chars, error}.';
