-- Норматив «человек на установку» и порог давления для техники.
--
-- ── Зачем (требование РП + исследование 15.11.2026) ───────────────────────
-- В справочнике было «сколько установок нужно», но НЕ было «сколько людей
-- обслуживают установку». Из-за этого:
--   • `posts` молча умножал всю бригаду вместе с мастером: при 2 постах
--     путь calc_kind='days' давал 2 полные бригады с мастерами (8 человек),
--     а путь 'hours' на том же объекте — 4 человека;
--   • нельзя было проверить, хватает ли парка: норма требовала 12 установок
--     при 2 реальных.
--
-- ── Источники цифр ────────────────────────────────────────────────────────
-- WJTA-IMCA Industry Best Practices §10.1-10.2: минимум ДВА человека на
--   установку — оператор сопла и оператор насоса; оператор насоса «следит
--   за оператором сопла постоянно» и держит вторичный аварийный стоп.
-- Safe Work Australia, Guide for Managing Risks from HP Water Jetting §7.6:
--   «обычно не менее двух операторов» на очистку теплообменника.
-- Veolia HP Water Jetting §25, §28: выше 400 бар observer обязателен,
--   nozzle → первичный стоп, observer → вторичный.
-- Mosaic Water Blasting 4.1.1-4.1.2: ≥276 бар (4000 psi) — два оператора;
--   ниже — допускается один.
-- ГЭСН 46-08-044-03: 0,19 чел·ч на 0,18 маш·ч → ОДИН рабочий на установку.
--   Это ТРУДОЗАТРАТЫ технологии, без второго человека на безопасность.
--   Поэтому в смете чел·ч идут по ГЭСН, а людей на объекте — по WJTA.
-- 902н п.199: работа в ёмкости — бригада ≥3 (1 внутри + наблюдающий +
--   спасатель снаружи); спасатель может совмещаться с наблюдающим.
--
-- Внутренняя история (work_norm_experiences, КАО «АЗОТ»): 7000 трубок за
--   2 месяца, 2 поста в 2 смены, 18 человек → 4 исполнителя на пост
--   (2 работают + 2 в ротации). Совпадает с WJTA.

ALTER TABLE work_norm_equipment
  ADD COLUMN IF NOT EXISTS people_per_unit NUMERIC,
  ADD COLUMN IF NOT EXISTS observer_min INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pressure_min_bar NUMERIC,
  ADD COLUMN IF NOT EXISTS pressure_max_bar NUMERIC,
  ADD COLUMN IF NOT EXISTS source_ref TEXT;

COMMENT ON COLUMN work_norm_equipment.people_per_unit IS
  'Операторов на одну установку (технология + безопасность). WJTA-IMCA §10.1-10.2: 2.';
COMMENT ON COLUMN work_norm_equipment.observer_min IS
  'Отдельный наблюдающий сверх people_per_unit. Только ОЗП/газ: 902н п.199, ФНП 528 п.49-50.';
COMMENT ON COLUMN work_norm_equipment.pressure_min_bar IS
  'С какого давления норма действует. Mosaic 4.1.1: от 276 бар нужен второй оператор.';
COMMENT ON COLUMN work_norm_equipment.source_ref IS
  'Основание норматива: стандарт или нормативный документ. Неподтверждённая ссылка хуже пустой.';

-- ── АВД для трубок: 2 оператора, от 690 бар ────────────────────────────────
UPDATE work_norm_equipment SET
  people_per_unit = 2,
  observer_min = 0,
  pressure_min_bar = 690,
  pressure_max_bar = 3000,
  source_ref = 'WJTA-IMCA §10.1-10.2 (2 оператора: сопло + насос); Safe Work Australia §7.6; Veolia §25,§28 (>400 бар — вторичный стоп); ГЭСН 46-08-044-03 (1 чел — только технология)'
WHERE code = 'avd_1000';

-- ── Мойка ВД для АВО: 2 оператора от 276 бар, 1 ниже ──────────────────────
UPDATE work_norm_equipment SET
  people_per_unit = 2,
  observer_min = 0,
  pressure_min_bar = 276,
  pressure_max_bar = 700,
  source_ref = 'Mosaic 4.1.1 (≥276 бар — два оператора) / 4.1.2 (<276 — один); ГЭСН 46-08-044-03'
WHERE code = 'avd_wash';

-- ── Мойка ВД для градирен: то же, что АВО ─────────────────────────────────
UPDATE work_norm_equipment SET
  people_per_unit = 2,
  observer_min = 0,
  pressure_min_bar = 276,
  pressure_max_bar = 700,
  source_ref = 'Mosaic 4.1.1/4.1.2; ГЭСН 13-06-005-01 (1 чел — технология)'
WHERE code = 'hp_washer_tower';

-- ── Ёмкости: 1 внутри, наблюдающий обязателен ─────────────────────────────
-- 902н п.199: бригада ≥3 (1 внутри + наблюдающий + спасатель снаружи),
-- функции наблюдающего и спасателя могут совмещаться → observer_min = 2.
UPDATE work_norm_equipment SET
  people_per_unit = 1,
  observer_min = 2,
  source_ref = '902н п.199 (бригада ≥3: 1 внутри + наблюдающий + спасатель); ФНП 528 п.49-50'
WHERE code IN ('scba', 'gas_analyzer');

-- ── Химия: АВД не нужна, состав фиксированный ─────────────────────────────
UPDATE work_norm_equipment SET
  people_per_unit = 3,
  observer_min = 0,
  source_ref = 'MODULE-norms §3.5: обвязка + контроль, не масштабируется объёмом'
WHERE code IN ('chem_tank', 'cip_pump', 'pickle_pump');

-- ── Инструмент: на пост, без отдельного человека ──────────────────────────
UPDATE work_norm_equipment SET
  people_per_unit = 0,
  observer_min = 0,
  source_ref = 'инструмент на пост, отдельный человек не требуется'
WHERE code IN ('torque_wrench', 'scaffold_avo', 'vulcan', 'lances', 'flex_lance_set');

SELECT code, sub_category,
       people_per_unit AS people, observer_min AS obs,
       pressure_min_bar AS from_bar,
       substring(source_ref from 1 for 60) AS source
FROM (SELECT code, category_code AS sub_category, people_per_unit, observer_min,
             pressure_min_bar, source_ref FROM work_norm_equipment WHERE is_active) t
ORDER BY category_code, code;
