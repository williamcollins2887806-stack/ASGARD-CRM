-- V574: рабочая память глубокого анализа Мимира (L1/L2/L3).
--
-- Зачем отдельная таблица: при сжатии контекста и рестарте сервиса
-- заметки и чек-лист исследования терялись бы. РП просит
-- «проанализируй тендер КАО Азот» — агент должен помнить, что уже
-- смотрел сагу, просчёты и общую папку, а не начинать с нуля.
--
-- Не путать с mimir_conversations.summary (резюме диалога после compact)
-- и mimir_chat_runs (состояние прогона шага). Здесь — именно конспект
-- исследования: цель, чек-лист, заметки, выводы.

CREATE TABLE IF NOT EXISTS mimir_research_state (
  conversation_id  BIGINT PRIMARY KEY,
  level            TEXT NOT NULL DEFAULT 'L1',
  goal             TEXT,
  checklist        JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes            JSONB NOT NULL DEFAULT '[]'::jsonb,
  findings         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status           TEXT NOT NULL DEFAULT 'idle',
  -- idle | planning | running | done | abandoned
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mimir_research_status
  ON mimir_research_state (status, updated_at DESC)
  WHERE status IN ('planning', 'running');

COMMENT ON TABLE mimir_research_state IS
  'Конспект глубокого анализа Мимира (L3): цель, чек-лист, заметки. Переживает рестарт и сжатие контекста.';
COMMENT ON COLUMN mimir_research_state.level IS
  'L1|L2|L3 — выбранный уровень задачи.';
COMMENT ON COLUMN mimir_research_state.checklist IS
  'Массив {id, title, done, skipped, note} — пункты исследования.';
COMMENT ON COLUMN mimir_research_state.notes IS
  'Массив {at, source, text, numbers} — заметки по ходу анализа.';
