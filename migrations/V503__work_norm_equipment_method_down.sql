-- V503 (down): убрать привязку норм техники к методу.
--
-- Откат возвращает схему к состоянию до 18.11.2026: фильтр в
-- `mtr-pipeline.deriveEquipment` тогда снова смотрит только на
-- `category_code`, и нормы химического контура (pickle_pump, chem_tank,
-- cip_pump) не находятся для категории `tubes`. Это ожидаемое поведение
-- старой версии, а не регресс.

BEGIN;

ALTER TABLE work_norm_equipment
  DROP COLUMN IF EXISTS category_aliases,
  DROP COLUMN IF EXISTS method_code;

COMMIT;
