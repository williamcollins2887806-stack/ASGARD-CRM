-- V570: контур OCR-распознавания сканов и автоматического переименования.
--
-- Что делает: фон читает сканы (папки scan и ObshayaAsgard/СКАНЫ),
-- распознаёт текст tesseract (rus+eng), классифицирует ИИ (тип + название
-- до 5 слов) и переименовывает файл в формат «СОГЛ - Доп. соглашение…».
--
-- Почему отдельная таблица, а не shared_drive_index: переименование меняет
-- rel_path, и индекс должен обновиться. OCR-очередь живёт своей жизнью —
-- можно остановить, перезапустить, посмотреть статистику.

CREATE TABLE IF NOT EXISTS shared_drive_ocr (
  id            BIGSERIAL PRIMARY KEY,
  rel_path      TEXT NOT NULL UNIQUE,      -- путь файла на шаре (обновляется при переименовании)
  original_name TEXT NOT NULL,             -- имя до обработки (для отката и логов)
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | failed | skipped
  ocr_text      TEXT,                      -- распознанный текст (до 20 000 символов)
  ocr_chars     INTEGER,                   -- длина текста (0 = пустой скан)
  doc_type      TEXT,                      -- аббревиатура: СОГЛ, ДОГ, СЧЕТ…
  doc_title     TEXT,                      -- название до 5 слов
  new_name      TEXT,                      -- как назвали после переименования
  attempts      SMALLINT NOT NULL DEFAULT 0,
  last_error    TEXT,
  processed_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Очередь: берём pending, свежие первыми
CREATE INDEX IF NOT EXISTS idx_sdo_status
  ON shared_drive_ocr (status, id);

-- Частые статусы для статистики
CREATE INDEX IF NOT EXISTS idx_sdo_type
  ON shared_drive_ocr (doc_type) WHERE doc_type IS NOT NULL;

COMMENT ON TABLE shared_drive_ocr IS
  'OCR-очередь сканов общей папки: tesseract → классификация ИИ → переименование. Воркер: src/services/scan-ocr-worker.js';

-- Состояние воркера: один ряд
CREATE TABLE IF NOT EXISTS shared_drive_ocr_state (
  id            SMALLINT PRIMARY KEY DEFAULT 1,
  running       BOOLEAN NOT NULL DEFAULT false,
  processed     BIGINT NOT NULL DEFAULT 0,
  total         BIGINT NOT NULL DEFAULT 0,
  skipped       BIGINT NOT NULL DEFAULT 0,
  failed        BIGINT NOT NULL DEFAULT 0,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  last_error    TEXT,
  CONSTRAINT shared_drive_ocr_state_single CHECK (id = 1)
);

INSERT INTO shared_drive_ocr_state (id) VALUES (1)
  ON CONFLICT (id) DO NOTHING;

-- Настройки: можно менять темп без пересборки
CREATE TABLE IF NOT EXISTS shared_drive_ocr_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO shared_drive_ocr_settings (key, value) VALUES
  ('enabled', '0'),            -- 1 = воркер работает
  ('day_class', 'slow'),        -- slow = 1 поток, fast = 2-3 потока
  ('day_interval_ms', '15000'), -- пауза между файлами днём (8:00-20:00)
  ('night_interval_ms', '5000'),-- пауза ночью
  ('batch_size', '3'),          -- сколько файлов в пачке (2-5 по заданию)
  ('max_pages', '5')            -- сколько страниц PDF распознавать (экономия времени)
ON CONFLICT (key) DO NOTHING;
