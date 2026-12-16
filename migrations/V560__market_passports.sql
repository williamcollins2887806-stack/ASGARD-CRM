-- V560: паспорта оборудования/ТМЦ на карточках маркетплейса
-- ──────────────────────────────────────────────────────────────────────────────
-- На карточке витрины (equipment + products «под заказ»): скан паспорта
-- (скачать / предпросмотр), номер паспорта, текст/данные из паспорта.
-- Привязка к market_card_key (серия/модель) + опционально к конкретной
-- единице equipment или product.

CREATE TABLE IF NOT EXISTS market_passports (
  id                BIGSERIAL PRIMARY KEY,
  market_card_key   TEXT REFERENCES market_card_archetypes(key) ON DELETE SET NULL,
  equipment_id      INTEGER REFERENCES equipment(id) ON DELETE CASCADE,
  product_id        INTEGER REFERENCES products(id) ON DELETE CASCADE,
  passport_number   TEXT,
  passport_info     TEXT,
  file_path         TEXT NOT NULL,
  file_name         TEXT,
  mime_type         TEXT,
  file_size         BIGINT,
  source_path       TEXT,
  doc_kind          TEXT NOT NULL DEFAULT 'passport',
  created_by        INTEGER REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT market_passports_owner_chk CHECK (
    market_card_key IS NOT NULL OR equipment_id IS NOT NULL OR product_id IS NOT NULL
  )
);

COMMENT ON TABLE market_passports IS
  'Сканы паспортов/сертификатов для карточек маркетплейса (наличие и под заказ).';
COMMENT ON COLUMN market_passports.market_card_key IS
  'Ключ серии карточки витрины — паспорт виден на всех единицах серии.';
COMMENT ON COLUMN market_passports.equipment_id IS
  'Опционально: паспорт конкретной единицы (серийный номер).';
COMMENT ON COLUMN market_passports.product_id IS
  'Опционально: паспорт номенклатуры под заказ.';
COMMENT ON COLUMN market_passports.passport_number IS
  'Номер паспорта / заводской № из документа.';
COMMENT ON COLUMN market_passports.passport_info IS
  'Краткие данные из паспорта (модель, характеристики, дата).';
COMMENT ON COLUMN market_passports.file_path IS
  'Путь относительно uploads/: equipment-passports/...';
COMMENT ON COLUMN market_passports.doc_kind IS
  'passport | certificate | manual | calibration | other';
COMMENT ON COLUMN market_passports.source_path IS
  'Исходный путь файла на диске импорта (D:\\СРМ\\...).';

CREATE INDEX IF NOT EXISTS idx_market_passports_card
  ON market_passports (market_card_key)
  WHERE market_card_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_market_passports_equipment
  ON market_passports (equipment_id)
  WHERE equipment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_market_passports_product
  ON market_passports (product_id)
  WHERE product_id IS NOT NULL;

-- Быстрый флаг на архетипе: есть ли хотя бы один паспорт
ALTER TABLE market_card_archetypes
  ADD COLUMN IF NOT EXISTS passport_count INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN market_card_archetypes.passport_count IS
  'Кэш числа прикреплённых market_passports по key (обновляется приложением).';
