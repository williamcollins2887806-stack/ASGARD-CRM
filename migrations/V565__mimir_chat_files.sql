-- V565: индекс файлов беседы Мимира — единый каталог поверх трёх хранилищ.
--
-- Заказчик 15.12.2026: «почему нельзя сделать так, чтобы модель знала, где
-- лежат все файлы чата, и при необходимости могла прочитать их заново».
--
-- Что было. В тендерном чате карта документов строилась из `documents` по
-- tender_id/pre_tender_id (buildDocMap). В ЛИЧНОМ чате такой привязки нет —
-- карты не было вообще, модель не знала о файлах ничего. Хуже: файл,
-- приложенный в чат, писался в os.tmpdir() и удалялся сразу после разбора
-- (fs.unlinkSync в POST /upload), а распознанный текст жил только в браузере
-- (S.attachments → attached_documents). Закрыл вкладку — документа нет.
--
-- Почему индекс, а не новое хранилище. Физически файлы уже лежат в трёх
-- местах, и у каждого свои права:
--   documents            — объект-владелец (tender/pre_tender/work/корреспонденция),
--                          права через assertTenderAccess; путь в `filename`;
--   agent_files/{uid}/   — созданное Мимиром, права по владельцу папки;
--   uploads/chat/        — старые вложения чата.
-- Переселять 8,6 ГБ и ломать ссылки/RBAC ради «единого места» нельзя.
-- Единым становится КАТАЛОГ: одна таблица отвечает «что относится к этой
-- беседе», а чтение идёт в родное хранилище с его проверкой прав.
--
-- Новое физически — только то, что раньше умирало: файлы, загруженные в чат.
-- Они кладутся в agent_files/{uid}/chat/{conversation_id}/ (см. routes).
--
-- Идемпотентно: IF NOT EXISTS везде.

CREATE TABLE IF NOT EXISTS mimir_chat_files (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL,
  user_id         INTEGER NOT NULL,

  -- doc        — запись в `documents` (source_id = documents.id)
  -- agent_file — файл в рабочей папке Мимира (source_id = путь внутри agent_files)
  -- chat_upload— файл, загруженный РП в чат (source_id = sha256[:12]_имя)
  source          TEXT NOT NULL,
  source_id       TEXT,

  name            TEXT NOT NULL,
  mime            TEXT,
  size_bytes      BIGINT,
  -- Ключ дедупликации: повторная загрузка того же паспорта не запускает
  -- OCR второй раз и не плодит строки (инцидент 15.12: паспорт на 39 стр.
  -- разбирали дважды по 15 и 18 минут).
  sha256          TEXT,

  -- Сколько символов распознанного текста доступно для чтения. NULL —
  -- ещё не считали (текст берётся из documents.ocr_text / с диска).
  chars           INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'ready',  -- ready | scanning | error
  error_text      TEXT,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mimir_chat_files_sha
  ON mimir_chat_files (conversation_id, sha256) WHERE sha256 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mimir_chat_files_src
  ON mimir_chat_files (conversation_id, source, source_id)
  WHERE source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mimir_chat_files_conv
  ON mimir_chat_files (conversation_id, id);

CREATE INDEX IF NOT EXISTS idx_mimir_chat_files_scanning
  ON mimir_chat_files (status) WHERE status = 'scanning';

COMMENT ON TABLE mimir_chat_files IS
  'Каталог файлов беседы Мимира: что модель может прочитать (doc/agent_file/chat_upload). Сами файлы лежат в своих хранилищах, здесь — привязка и метаданные.';
COMMENT ON COLUMN mimir_chat_files.source IS
  ' хранилище файла: doc (documents), agent_file (agent_files/{uid}), chat_upload (agent_files/{uid}/chat/{conv}).';
COMMENT ON COLUMN mimir_chat_files.source_id IS
  'doc: documents.id; agent_file: путь внутри agent_files; chat_upload: sha256[:12]_имя файла.';
