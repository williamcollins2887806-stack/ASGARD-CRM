-- V499: единый контрагент — псевдонимы написаний и контакты.
--
-- ЗАДАЧА (заказчик 17.11.2026): «не должно быть разного написания и разных
-- карточек с одним ИНН».
--
-- Аудит прода 17.11.2026 показал 3 пары, где одно юрлицо записано по-разному:
--   9728132048 — ООО «УК «МАГИСТР» / ООО «Учебный комбинат «Магистр» (42 док.);
--   7702211710 — ООО «Газпром Питание» / Астраханское управление / Филиал (5);
--   4216008105 — ООО «Благоустройство Запсиба» / Обособленное подразделение (7).
-- Дублей карточек по ИНН — 0, поэтому карточки НЕ сливаем: храним канон и
-- псевдонимы, группировка в UI идёт по ИНН/канону, а не по строке имени.
--
-- supplier_contacts уже создана в V150 (модель «контактное лицо»: full_name,
-- role, phone, email). Вторую таблицу не заводим — расширяем её.
--
-- Идемпотентна.

CREATE TABLE IF NOT EXISTS counterparty_aliases (
  id             SERIAL PRIMARY KEY,
  inn            VARCHAR(12),
  alias_norm     TEXT NOT NULL,
  alias_raw      TEXT,
  canonical_name TEXT,
  source         VARCHAR(16) NOT NULL DEFAULT 'manual', -- dadata | manual | contract | invoice
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Один и тот же псевдоним не дублируется в рамках ИНН.
CREATE UNIQUE INDEX IF NOT EXISTS uq_counterparty_alias
  ON counterparty_aliases (COALESCE(inn, ''), alias_norm);

CREATE INDEX IF NOT EXISTS idx_counterparty_alias_norm
  ON counterparty_aliases (alias_norm);

COMMENT ON TABLE counterparty_aliases IS
  'V499: написания контрагента, сведённые к одному канону. Группировка в UI идёт по ИНН + канону.';

-- Канон и история написаний в карточке поставщика.
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS canonical_name TEXT;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS name_aliases JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_source VARCHAR(16);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS closing_delivery VARCHAR(16);  -- edo | scan | original
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS originals_address TEXT;

COMMENT ON COLUMN suppliers.canonical_name IS
  'V499: официальное имя из Dadata (name.short_with_opf). Подпись группы в UI.';
COMMENT ON COLUMN suppliers.name_aliases IS
  'V499: встреченные написания (массив строк) — историю формулировок не теряем.';
COMMENT ON COLUMN suppliers.contact_source IS
  'V499: откуда контакты — manual > contract > dadata > invoice > excel.';
COMMENT ON COLUMN suppliers.closing_delivery IS
  'V499: как контрагент присылает закрывающие — edo (ЭДО), scan (скан на почту), original (оригиналы).';
COMMENT ON COLUMN suppliers.originals_address IS
  'V499: куда просить оригиналы, если способ original.';

-- supplier_contacts (V150): контакт может быть без ФИО — из счёта часто только
-- «почта для документов» или телефон в шапке. Пустая строка честнее выдумки.
ALTER TABLE supplier_contacts ALTER COLUMN full_name DROP NOT NULL;
ALTER TABLE supplier_contacts ALTER COLUMN full_name SET DEFAULT '';
ALTER TABLE supplier_contacts ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'manual';

COMMENT ON COLUMN supplier_contacts.source IS
  'V499: manual | contract | dadata | invoice | excel. Ручной ввод не затирается автоматикой.';

-- Дедупликация: один адрес/телефон не должен появляться дважды на контрагента.
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_contact_email
  ON supplier_contacts (supplier_id, lower(email))
  WHERE COALESCE(email, '') <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_contact_phone
  ON supplier_contacts (supplier_id, regexp_replace(COALESCE(phone, ''), '\D', '', 'g'))
  WHERE COALESCE(phone, '') <> '';
