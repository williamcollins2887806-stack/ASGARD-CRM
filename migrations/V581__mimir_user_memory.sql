-- V581 (D-580, WP7): личная память Мимира между чатами (как ChatGPT / Claude).
--
-- Зачем: Мимир помнит устойчивые предпочтения и правила КОНКРЕТНОГО
-- пользователя между разными чатами (личными, тендерными, заявками), а
-- пользователь может её смотреть, править, удалять и отключать.
--
-- Скоуп памяти — пользователь, а не чат: scope_key = 'user' по умолчанию
-- (работает везде) или 'object:<root>' для проектных заметок конкретного
-- объекта (tender-2272 и т.п., как project memory у Claude).
-- Идемпотентно.

CREATE TABLE IF NOT EXISTS mimir_user_memory (
  id                BIGSERIAL PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_key         TEXT NOT NULL DEFAULT 'user',
  kind              TEXT NOT NULL DEFAULT 'fact' CHECK (kind IN ('preference', 'rule', 'fact')),
  text              TEXT NOT NULL,
  tags              TEXT[] NOT NULL DEFAULT '{}'::text[],
  confidence        REAL NOT NULL DEFAULT 0.8,
  pinned            BOOLEAN NOT NULL DEFAULT false,
  source_message_id BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at      TIMESTAMPTZ,
  archived_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_mimir_user_memory_owner
  ON mimir_user_memory (user_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_mimir_user_memory_scope
  ON mimir_user_memory (user_id, scope_key, archived_at);

CREATE TABLE IF NOT EXISTS mimir_user_instructions (
  user_id          INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  instructions     TEXT NOT NULL DEFAULT '',
  memory_enabled   BOOLEAN NOT NULL DEFAULT true,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mimir_memory_audit (
  id         BIGSERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  action     TEXT NOT NULL,
  memory_id  BIGINT,
  before     JSONB,
  after      JSONB,
  at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mimir_memory_audit_user
  ON mimir_memory_audit (user_id, at DESC);

COMMENT ON TABLE mimir_user_memory IS
  'D-580 (WP7): личная память Мимира — устойчивые факты/предпочтения пользователя между чатами.';
COMMENT ON COLUMN mimir_user_memory.scope_key IS
  'user — личная память (везде); object:<root> — проектная заметка конкретного объекта.';
COMMENT ON TABLE mimir_user_instructions IS
  'D-580 (WP7): личные инструкции пользователя (аналог custom instructions) и тумблер «использовать память».';
