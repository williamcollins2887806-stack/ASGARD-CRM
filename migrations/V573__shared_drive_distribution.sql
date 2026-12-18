-- V573: распределение отсканированных документов из СКАНЫ по связанным папкам.
--
-- Требование заказчика (18.12.2026):
--   1. Скан лежит в папке СКАНЫ 72 часа, после чего его перемещают в
--      подходящую папку (тендер, папка человека, папка компании и т.п.).
--   2. Подходящая папка определяется не только по названию, а по
--      СОДЕРЖИМОМУ: что лежит в папке-кандидате (имена файлов + OCR-текст)
--      и что написано в скане.
--   3. Решение принимает Мимир (LLM) — ему отдают текст скана и список
--      кандидатов с содержимым; он возвращает папку или «не уверен».
--   4. Переносим ТОЛЬКО при уверенности (уверенность >= порога) и только
--      если целевая папка существует. Иначе скан остаётся в СКАНЫ и
--      помечается как «не распределён» (повторная попытка позже).

CREATE TABLE IF NOT EXISTS shared_drive_distribution (
  id BIGSERIAL PRIMARY KEY,
  -- Запись OCR-скана, который распределяется.
  ocr_id BIGINT NOT NULL REFERENCES shared_drive_ocr(id) ON DELETE CASCADE,
  -- Текущий путь файла (в СКАНЫ или уже в целевой папке).
  rel_path TEXT NOT NULL,
  -- Статус: pending | planned | moved | needs_review | skipped | error
  status TEXT NOT NULL DEFAULT 'pending',
  -- Целевая папка (rel_path), куда решили переместить.
  target_dir TEXT,
  -- Обоснование выбора (текст Мимира): почему именно эта папка.
  reason TEXT,
  -- Уверенность 0..100.
  confidence SMALLINT,
  -- Кандидаты, которые рассматривали (jsonb-массив {dir, score, why}).
  candidates JSONB,
  -- Когда файл попал в СКАНЫ (mtime/первая запись) — отсчёт 72 часов.
  in_scans_since TIMESTAMPTZ,
  -- Когда распределён (перемещён) и куда.
  moved_at TIMESTAMPTZ,
  moved_to TEXT,
  -- Ошибка последней попытки.
  last_error TEXT,
  attempts SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ocr_id)
);

CREATE INDEX IF NOT EXISTS idx_sdd_status ON shared_drive_distribution (status, id);
CREATE INDEX IF NOT EXISTS idx_sdd_rel_path ON shared_drive_distribution (rel_path);
CREATE INDEX IF NOT EXISTS idx_sdd_moved_at ON shared_drive_distribution (moved_at) WHERE moved_at IS NOT NULL;

-- Настройки контура распределения (одна строка на ключ).
CREATE TABLE IF NOT EXISTS shared_drive_distribution_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

INSERT INTO shared_drive_distribution_settings (key, value) VALUES
  ('enabled', '1'),
  ('hold_hours', '72'),              -- сколько файл обязан пролежать в СКАНЫ
  ('min_confidence', '70'),          -- минимальная уверенность для переноса
  ('batch_size', '10'),              -- сколько файлов рассматривать за тик
  ('interval_ms', '900000'),         -- пауза между тиками (15 мин)
  ('last_run_at', '')
ON CONFLICT (key) DO NOTHING;
