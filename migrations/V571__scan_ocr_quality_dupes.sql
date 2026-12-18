-- V571: качество OCR и настоящие дубли сканов.
--
-- 1. file_hash — sha256 содержимого файла. Одинаковый хеш = один и тот же
--    документ отсканирован дважды → настоящий дубль (помечаем is_duplicate).
--    Разный хеш при одинаковом «Нечитаемый скан» → это РАЗНЫЕ документы,
--    просто OCR не смог их прочитать.
-- 2. ocr_quality — доля русских букв в тексте (0..100). Ниже ~35% — мусор:
--    такой файл НЕ переименовываем, оставляем исходное имя (БЖ.pdf и т.п.),
--    иначе десятки разных документов получают одно имя «Нечитаемый скан».

ALTER TABLE shared_drive_ocr
  ADD COLUMN IF NOT EXISTS file_hash TEXT,
  ADD COLUMN IF NOT EXISTS ocr_quality SMALLINT,
  ADD COLUMN IF NOT EXISTS is_duplicate BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS duplicate_of BIGINT;

CREATE INDEX IF NOT EXISTS idx_sdo_file_hash
  ON shared_drive_ocr (file_hash) WHERE file_hash IS NOT NULL;

COMMENT ON COLUMN shared_drive_ocr.file_hash IS
  'sha256 содержимого файла: одинаковый хеш = один и тот же документ, отсканированный дважды';
COMMENT ON COLUMN shared_drive_ocr.ocr_quality IS
  'Доля русских букв в распознанном тексте, % (ниже 35 — мусор, не переименовываем)';
