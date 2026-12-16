-- V552: колонка metadata у mimir_conversations и metadata у mimir_messages.
--
-- ДЕФЕКТ (найден верификатором 06.12.2026, класс «дрейф схемы»):
--   Код чата и Мимир Live пишут `metadata` в `mimir_conversations`
--   (`mimir_chat_api.js` ищет беседу по `metadata->>'tender_id'`,
--   `mimir_live.js` создаёт голосовую беседу), но НИ ОДНА миграция эту
--   колонку не создаёт. `V001__initial_schema.sql` её тоже не содержит.
--   На проде она появилась ручным ALTER и потому есть, а на базе, собранной
--   только из миграций, любой INSERT с metadata падает.
--
--   Хуже: ошибка глоталась в catch, и разговор продолжался БЕЗ истории —
--   директор не находил в чате ни разговора, ни показанных отчётов.
--
-- Что делаем: приводим схему в соответствие с кодом. Обе колонки
-- идемпотентны (IF NOT EXISTS), на проде ничего не меняют.

ALTER TABLE mimir_conversations
  ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}'::jsonb;

COMMENT ON COLUMN mimir_conversations.metadata IS
  'Ключ беседы: {tender_id, pre_tender_id, work_id, root_kind, root_id, kind}. Чаты объектов и голосовые (kind=live).';

-- Индексы под поиск беседы: код фильтрует по metadata->>'tender_id' и
-- metadata->>'kind' на каждом открытии чата.
CREATE INDEX IF NOT EXISTS ix_mimir_conv_tender
  ON mimir_conversations ((metadata->>'tender_id'));

CREATE INDEX IF NOT EXISTS ix_mimir_conv_pre_tender
  ON mimir_conversations ((metadata->>'pre_tender_id'));

CREATE INDEX IF NOT EXISTS ix_mimir_conv_kind
  ON mimir_conversations ((metadata->>'kind'));

-- metadata у сообщений тоже не создавалась миграцией, а код её читает
-- (metadata.files, metadata.blocks, metadata.voice для голосовых реплик).
ALTER TABLE mimir_messages
  ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}'::jsonb;

COMMENT ON COLUMN mimir_messages.metadata IS
  'Файлы, блоки-артефакты и признак голосовой реплики: {files, blocks, steps, ms, voice, voice_preview}.';

-- Голосовые реплики не показываются в ленте чата (фильтр в mimir_chat_api.js
-- по metadata.voice). Частичный индекс ускоряет их выборку для контекста мозга.
CREATE INDEX IF NOT EXISTS ix_mimir_msg_voice
  ON mimir_messages ((metadata->>'voice'))
  WHERE metadata->>'voice' = 'true';
