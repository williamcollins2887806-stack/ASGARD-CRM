-- V582 (D-580, WP8): субагенты чата Мимира (не Conductor — мёртвый модуль).
--
-- Мимир (оркестратор) может создавать агентов-помощников с изолированным
-- контекстом и делегировать им часть работы в ЛЮБЫХ задачах чата (работы,
-- заявки, склад, финансы, документы, общая папка, переписка, рынок, разбор
-- файлов). Субагент — только чтение, работа от имени того же пользователя,
-- с проверкой прав на каждом шаге; запись в карточку делает только Мимир
-- после подтверждения РП.
--
-- Отдельная таблица (НЕ mimir_agent_runs / mimir_conductor_runs).
-- prompt_sent/answer_text — для модалки субагента (как в Cursor).
-- Идемпотентно.

CREATE TABLE IF NOT EXISTS mimir_chat_subagents (
  id                     BIGSERIAL PRIMARY KEY,
  parent_conversation_id BIGINT,
  parent_turn_id         TEXT,
  run_id                 BIGINT,
  user_id                INTEGER NOT NULL,
  type                   TEXT NOT NULL DEFAULT 'researcher',
  goal                   TEXT NOT NULL,
  instructions           TEXT,
  status                 TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'running', 'done', 'error', 'cancelled')),
  result_summary         TEXT,
  answer_text            TEXT,
  prompt_sent            TEXT,
  facts                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  sources                JSONB NOT NULL DEFAULT '[]'::jsonb,
  gaps                   JSONB NOT NULL DEFAULT '[]'::jsonb,
  tool_calls             JSONB NOT NULL DEFAULT '[]'::jsonb,
  tokens_in              INTEGER NOT NULL DEFAULT 0,
  tokens_out             INTEGER NOT NULL DEFAULT 0,
  cost_rub               NUMERIC(12,4) NOT NULL DEFAULT 0,
  error_text             TEXT,
  started_at             TIMESTAMPTZ,
  finished_at            TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_subagents_conv
  ON mimir_chat_subagents (parent_conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_mimir_chat_subagents_user_status
  ON mimir_chat_subagents (user_id, status);

COMMENT ON TABLE mimir_chat_subagents IS
  'D-580 (WP8): субагенты чата Мимира — изолированный контекст, только чтение, модалка запрос/ответ.';
COMMENT ON COLUMN mimir_chat_subagents.prompt_sent IS
  'Фактический запрос, отправленный Мимиром субагенту (для модалки, как в Cursor).';
COMMENT ON COLUMN mimir_chat_subagents.answer_text IS
  'Полный ответ субагента (не только summary).';
