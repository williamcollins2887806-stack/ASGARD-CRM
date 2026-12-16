-- V550: журнал голосовых сеансов Мимир Live.
--
-- Зачем: голосовой разговор с Олавом идёт через внешний GPT-Live и тарифицируется
-- посекундно (6,77 ₽/мин). Без журнала нельзя ни показать директору расход, ни
-- ограничить дневной лимит, ни понять, почему сеанс оборвался.
--
-- Ключевые решения:
--   • Один активный сеанс на пользователя — частичный уникальный индекс.
--     Два одновременных разговора с одного аккаунта не имеют смысла и жгут
--     баланс вдвое.
--   • `cost_rub` считаем сами из `session.usage.updated` (шлюз присылает секунды).
--   • Аудио НЕ храним: в базе только текстовые расшифровки в mimir_messages.
--     Запись голоса — персональные данные, и хранить её мы не собираемся.

CREATE TABLE IF NOT EXISTS mimir_live_sessions (
  id               serial PRIMARY KEY,
  user_id          integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id  bigint REFERENCES mimir_conversations(id) ON DELETE SET NULL,
  provider_session_id text,
  model            text NOT NULL DEFAULT 'gpt-live-1',
  status           text NOT NULL DEFAULT 'connecting',
  started_at       timestamptz NOT NULL DEFAULT NOW(),
  ended_at         timestamptz,
  active_seconds   integer NOT NULL DEFAULT 0,
  billed_seconds   integer NOT NULL DEFAULT 0,
  -- standby_seconds: время, когда разговор шёл, но модель молчала
  -- (в GPT-Live это отдельный тариф $0.02/мин вместо $0.05). Шлюз отдаёт
  -- только суммарные секунды, поэтому здесь фиксируем разницу, если она
  -- когда-нибудь появится в usage; столбец нужен, чтобы не менять схему.
  standby_seconds  integer NOT NULL DEFAULT 0,
  cost_rub         numeric(10,2) NOT NULL DEFAULT 0,
  delegation_count integer NOT NULL DEFAULT 0,
  error_text       text,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE mimir_live_sessions IS
  'Сеансы голосового разговора Мимир Live. Аудио не хранится — только расшифровки.';

-- Идемпотентный долив колонок: таблица могла быть создана раньше без них.
-- `CREATE TABLE IF NOT EXISTS` существующую таблицу НЕ меняет, поэтому
-- standby_seconds без явного ALTER не появлялся (проверено 06.12.2026).
ALTER TABLE mimir_live_sessions
  ADD COLUMN IF NOT EXISTS standby_seconds integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN mimir_live_sessions.status IS
  'connecting | active | closed | error | limit_stop';
COMMENT ON COLUMN mimir_live_sessions.active_seconds IS
  'Секунды звукового сеанса по данным поставщика (session.usage.updated).';
COMMENT ON COLUMN mimir_live_sessions.cost_rub IS
  'Списано рублей за сеанс, считается из billed_seconds × тариф.';

-- Один незакрытый сеанс на пользователя.
CREATE UNIQUE INDEX IF NOT EXISTS ux_mimir_live_one_active
  ON mimir_live_sessions (user_id)
  WHERE status IN ('connecting', 'active');

-- Дневной лимит считается по этой выборке.
CREATE INDEX IF NOT EXISTS ix_mimir_live_user_day
  ON mimir_live_sessions (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS ix_mimir_live_conversation
  ON mimir_live_sessions (conversation_id);
