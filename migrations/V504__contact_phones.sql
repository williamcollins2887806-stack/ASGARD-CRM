-- V504: дополнительные телефоны контактов (вкладка «Контакты» в доке Хугинн).
--
-- ЗАЧЕМ. У users / employees / supplier_contacts номер живёт в одной колонке
-- phone. Требование заказчика (17.11.2026): «изменять тоже только добавить
-- нового или добавить ещё один номер». Второй, третий номер хранить негде.
--
-- РЕШЕНИЕ. Одна общая таблица на все три раздела справочника контактов:
--   kind = 'office'     → ref_id = users.id
--   kind = 'crew'       → ref_id = employees.id
--   kind = 'contractor' → ref_id = customers.inn (текстом, customers без id)
--                         или suppliers.id — различаем полем source
--
-- Существующие phone/phone2 НЕ переносим: они остаются первичным источником и
-- показываются первыми. Здесь только добавленные номера, поэтому миграция
-- данных не нужна и ничего не дублируется.
--
-- Идемпотентна.

CREATE TABLE IF NOT EXISTS contact_phones (
  id          SERIAL PRIMARY KEY,
  kind        VARCHAR(16) NOT NULL CHECK (kind IN ('office', 'crew', 'contractor')),
  -- Текстом, а не INTEGER: у контрагента ключ — ИНН, а не числовой id.
  ref_id      VARCHAR(64) NOT NULL,
  -- Для contractor: customers (по ИНН) или suppliers (по id). У остальных NULL.
  source      VARCHAR(16),
  phone       VARCHAR(64) NOT NULL,
  label       VARCHAR(64),
  is_primary  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Дедуп по нормализованному номеру внутри одной карточки: '+7 912 345-67-89',
-- '89123456789' и '8 (912) 345 67 89' — один и тот же номер.
-- Нормализация как в коде проекта (customers.js:887, pbx/index.js:634):
-- только цифры, сравнение по последним 10 — так '+7' и '8' не дают дубль.
CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_phones_norm
  ON contact_phones (
    kind,
    ref_id,
    COALESCE(source, ''),
    right(regexp_replace(phone, '\D', '', 'g'), 10)
  );

CREATE INDEX IF NOT EXISTS idx_contact_phones_ref
  ON contact_phones (kind, ref_id);

-- Один «основной» добавленный номер на карточку (первичный живёт в phone).
CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_phones_one_primary
  ON contact_phones (kind, ref_id, COALESCE(source, ''))
  WHERE is_primary = true;

COMMENT ON TABLE contact_phones IS
  'Дополнительные телефоны контактов (V504). Первичный номер остаётся в users.phone / employees.phone / supplier_contacts.phone.';
COMMENT ON COLUMN contact_phones.ref_id IS
  'office → users.id, crew → employees.id, contractor → customers.inn или suppliers.id';
COMMENT ON COLUMN contact_phones.source IS
  'Только для kind=contractor: customers | suppliers';
