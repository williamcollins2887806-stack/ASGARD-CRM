-- V579 (D-580, WP2-2.1): изоляция заметок исследования по ОБЪЕКТУ.
--
-- Дефект: `mimir_research_state` был привязан только к `conversation_id`.
-- Заметки разбора тендера 2272 пересказывались в другой вопрос (2280 или
-- определение «что такое тендерный разбор»). Теперь ключ состояния —
-- (conversation_id, object_key), где object_key = корень цепочки
-- (`tender-2272`, `pre_tender-900`, `work-55`) или `general` для личного чата.
--
-- Идемпотентно: колонка добавляется IF NOT EXISTS; PK пересобирается только
-- если он ещё не составной (проверка по pg_constraint).

ALTER TABLE mimir_research_state
  ADD COLUMN IF NOT EXISTS object_key TEXT NOT NULL DEFAULT 'general';

-- Уникальность для ON CONFLICT (conversation_id, object_key).
CREATE UNIQUE INDEX IF NOT EXISTS uq_mimir_research_conv_object
  ON mimir_research_state (conversation_id, object_key);

CREATE INDEX IF NOT EXISTS idx_mimir_research_object
  ON mimir_research_state (object_key, updated_at DESC);

-- Старый PK по conversation_id мешает второму объекту в той же беседе?
-- Нет: conversation_id больше не единственный — оставляем PK, но снимаем
-- его, только если он не составной (идемпотентно, в DO-блоке).
DO $$
DECLARE
  pk_cols text;
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    INTO pk_cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
   WHERE c.relname = 'mimir_research_state'
     AND n.nspname = 'public'
     AND i.indisprimary;
  IF pk_cols IS NOT NULL AND pk_cols = 'conversation_id' THEN
    EXECUTE 'ALTER TABLE mimir_research_state DROP CONSTRAINT mimir_research_state_pkey';
    EXECUTE 'ALTER TABLE mimir_research_state ADD CONSTRAINT mimir_research_state_pkey PRIMARY KEY (conversation_id, object_key)';
  END IF;
END $$;

COMMENT ON COLUMN mimir_research_state.object_key IS
  'Корень цепочки объекта (tender-2272 / pre_tender-900 / work-55) или general — изоляция заметок L3 по объекту (D-580).';
