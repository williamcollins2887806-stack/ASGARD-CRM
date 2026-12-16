-- V503: привязка норм техники к МЕТОДУ и синонимам категорий.
--
-- ── Зачем (дефект 18.11.2026, тендер 1350) ────────────────────────────────
-- Справочник `work_norm_equipment` привязан ТОЛЬКО к `category_code`:
--   pickle_pump → pipelines   (насос циркуляции протравки)
--   chem_tank   → boilers     (ёмкость реагента)
--   cip_pump    → plates      (насос CIP)
--
-- Позиция «Химическая очистка трубной системы маслоохладителя»
-- классифицируется как `tubes` + метод `chem`. Ни одна из трёх норм не
-- подходит: категории разные, поля `method_code` в справочнике не было
-- вовсе. Итог: `deriveEquipment` не находил ни насоса, ни ёмкости —
-- техника приходила только из regex-заглушек `EQUIPMENT_HINTS` (kind
-- `chemical`) с ценой-ориентиром 150–200 тыс. ₽, то есть по совпадению
-- слова «химическ», а не по нормативу.
--
-- На 1350 работы идут пятью окнами: циркуляционный насос и ёмкость под
-- раствор нужны на каждом. В расчёте их не было.
--
-- ── Что делаем ────────────────────────────────────────────────────────────
-- 1. Добавляем `method_code`: норма действует для метода работ, а не только
--    для категории. Насос протравки нужен при `chem`, АВД — при `hydro`.
-- 2. Добавляем `category_aliases`: список категорий, для которых норма тоже
--    годится. Насос протравки обслуживает и `pipelines` (своя категория),
--    и `tubes`/`chem_circuits` с химическим методом.
-- 3. Проставляем значения существующим 13 нормам.
--
-- Фильтр в `mtr-pipeline.deriveEquipment` подходит по ЛЮБОМУ из трёх
-- признаков: категория → метод → синоним. Дубли не появляются: ключ
-- склейки — канон имени (`CANON`).

BEGIN;

-- 1. Колонки
ALTER TABLE work_norm_equipment
  ADD COLUMN IF NOT EXISTS method_code       TEXT,
  ADD COLUMN IF NOT EXISTS category_aliases  TEXT[];

COMMENT ON COLUMN work_norm_equipment.method_code IS
  'Метод работ, для которого действует норма (chem, hydro, blast, mech). NULL = любой.';
COMMENT ON COLUMN work_norm_equipment.category_aliases IS
  'Дополнительные категории, для которых норма годится (насос протравки → pipelines + tubes).';

-- 2. Привязка методов по смыслу нормы
--    Химический контур: насос циркуляции, ёмкость, CIP-насос.
UPDATE work_norm_equipment SET method_code = 'chem'
 WHERE code IN ('pickle_pump', 'chem_tank', 'cip_pump') AND method_code IS NULL;

--    Гидроструй: АВД, копья, комплект копий — это метод hydro/gdo.
UPDATE work_norm_equipment SET method_code = 'hydro'
 WHERE code IN ('avd_1000', 'lances', 'flex_lance_set', 'avd_wash', 'hp_washer_tower')
   AND method_code IS NULL;

--    Пневмоимпульс (Вулкан) — отдельный метод очистки, не химия и не гидро.
UPDATE work_norm_equipment SET method_code = 'mech'
 WHERE code = 'vulcan' AND method_code IS NULL;

--    СИЗ и газоанализатор — от метода не зависят, работают на любых работах
--    в замкнутом пространстве. Оставляем method_code = NULL (годится всем).

-- 3. Синонимы категорий
--    Химическая техника нужна там, где чистится трубный пучок или контур.
UPDATE work_norm_equipment
   SET category_aliases = ARRAY['tubes', 'chem_circuits', 'boilers', 'vessels']
 WHERE code IN ('pickle_pump', 'chem_tank', 'cip_pump');

--    Гидроструй для трубных пучков — и для пластинчатых ТО (там тоже hydro),
--    и для сосудов (внутренняя мойка).
UPDATE work_norm_equipment
   SET category_aliases = ARRAY['tubes', 'plates', 'vessels']
 WHERE code IN ('avd_1000', 'lances', 'flex_lance_set');

--    Леса/подмости под секцию АВО — только АВО.
UPDATE work_norm_equipment
   SET category_aliases = ARRAY['avo']
 WHERE code = 'scaffold_avo';

COMMIT;

-- ── Проверка после наката ─────────────────────────────────────────────────
-- Должно вернуть 6 строк с method_code:
--   SELECT code, category_code, method_code, category_aliases
--     FROM work_norm_equipment WHERE method_code IS NOT NULL ORDER BY code;
--
-- И на позиции `tubes` + `chem` должны находиться pickle_pump и chem_tank:
--   node -e "..." (см. tests/mtr-norm-by-method.test.js)
