-- V569: индекс общей папки офиса для поиска по всему диску.
--
-- Зачем таблица, если есть SMB: рекурсивный обход 255 тыс. файлов занимает
-- 68 минут и не может обслуживать поиск на каждый запрос. Индекс строится
-- фоновым воркером, поиск читает из PostgreSQL за миллисекунды.
--
-- Почему не полнотекстовый: в PDF на шаре нет текстового слоя (проверено
-- 16.12.2026 — 0 символов в четырёх документах, это чистые сканы). Поиск по
-- именам даёт результат сразу, поиск по содержимому потребовал бы OCR всех
-- 255 тыс. файлов.

CREATE TABLE IF NOT EXISTS shared_drive_index (
  id          BIGSERIAL PRIMARY KEY,
  rel_path    TEXT NOT NULL UNIQUE,       -- 'ObshayaAsgard/Тендеры/…/файл.pdf'
  name        TEXT NOT NULL,              -- только имя файла
  is_dir      BOOLEAN NOT NULL DEFAULT false,
  size_bytes  BIGINT,
  mtime       TIMESTAMPTZ,
  ext         TEXT,                       -- '.pdf', '.docx' — в нижнем регистре
  depth       SMALLINT NOT NULL DEFAULT 0,-- уровень от корня (0 = верхний)
  indexed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Поиск по подстроке в имени: gin_trgm_ops работает с ILIKE '%…%'
CREATE INDEX IF NOT EXISTS idx_sdi_name_trgm
  ON shared_drive_index USING gin (name gin_trgm_ops);

-- Точный путь: для проверки «файл уже в индексе»
CREATE INDEX IF NOT EXISTS idx_sdi_relpath
  ON shared_drive_index (rel_path text_pattern_ops);

-- Листинг по каталогу: поиск детей конкретной папки при инкрементальном обходе
CREATE INDEX IF NOT EXISTS idx_sdi_depth
  ON shared_drive_index (depth, rel_path);

-- Сортировка результатов по свежести
CREATE INDEX IF NOT EXISTS idx_sdi_mtime
  ON shared_drive_index (mtime DESC NULLS LAST);

-- Фильтр по расширению (чипы «PDF», «Word», «Excel»)
CREATE INDEX IF NOT EXISTS idx_sdi_ext
  ON shared_drive_index (ext) WHERE ext IS NOT NULL;

COMMENT ON TABLE shared_drive_index IS
  'Индекс файлов общей папки офиса (\\\\192.168.22.10\\WorkFolder) для поиска по имени. Строится воркером src/services/shared-drive-indexer.js, источник — SMB-мост.';

-- Состояние воркера: один ряд, чтобы UI показывал прогресс первого прогона
CREATE TABLE IF NOT EXISTS shared_drive_index_state (
  id            SMALLINT PRIMARY KEY DEFAULT 1,
  running       BOOLEAN NOT NULL DEFAULT false,
  scanned       BIGINT NOT NULL DEFAULT 0,
  total_files   BIGINT NOT NULL DEFAULT 0,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  last_error    TEXT,
  CONSTRAINT shared_drive_index_state_single CHECK (id = 1)
);

INSERT INTO shared_drive_index_state (id) VALUES (1)
  ON CONFLICT (id) DO NOTHING;
