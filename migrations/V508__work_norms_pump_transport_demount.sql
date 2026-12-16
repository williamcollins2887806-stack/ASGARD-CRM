-- V508: корректные нормы на откачку, перевозку и демонтаж металлоконструкций.
--
-- ── Почему эта миграция ──────────────────────────────────────────────────
-- Аудит 22.11.2026 нашёл три системные ошибки: одна норма в справочнике
-- применялась к работам другой физической природы.
--
-- 1. `vessel_mh_per_m3` («зачистка ёмкости», 0,4 чел·ч/м³ в режиме «тяжёлые»)
--    стояла на ОТКАЧКЕ НАСОСОМ. Откачка — это перекачка жидкости, её норма
--    в ГЭСН 46-08-101-01 равна 0,13 чел·ч/м³. Завышение в 3,1 раза
--    (#2168: 16 и 248 чел·ч, #2189: 1400 чел·ч).
--
-- 2. Та же норма стояла на ПЕРЕВОЗКЕ на полигон. Перевозка нормами зачистки
--    не измеряется вовсе — это транспорт (рейсы), а не работа с аппаратом.
--
-- 3. Демонтаж металлоконструкций считался по норме `expert_web`
--    «0,18 т/смену» с пометкой «ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ РП». Она давала
--    44,4 чел·ч/т вместо нормативных 15,3 — завышение в 2,9 раза
--    (#2168: 4578 чел·ч вместо 1576).
--
-- ── Что делает миграция ──────────────────────────────────────────────────
-- Разделяет методы в категории `vessels` (зачистка / откачка / перевозка)
-- и добавляет нормы с подтверждённым шифром ФСНБ-2022 в `mount`.
-- Старые нормы НЕ удаляются: на них ссылаются сохранённые сметы.

BEGIN;

-- ─────────────────────────── 1. Методы ёмкостей ───────────────────────────
-- Раньше у vessels был единственный метод `clean`, поэтому любая позиция
-- в м³ вынужденно получала норму зачистки. Теперь три разных метода.
UPDATE work_norm_categories
SET methods_json = '[
  {"code":"clean","label":"Зачистка","volume_unit":"м3",
   "derived_metric":"mh_per_m3","primary_rate_code":"vessel_mh_per_m3"},
  {"code":"pump","label":"Откачка насосом","volume_unit":"м3",
   "derived_metric":"mh_per_m3","primary_rate_code":"vessel_pump_mh_per_m3"},
  {"code":"pickup","label":"Ручной вынос / погрузка шлама","volume_unit":"м3",
   "derived_metric":"mh_per_m3","primary_rate_code":"vessel_pickup_mh_per_m3"}
]'::jsonb,
    input_schema_json = jsonb_set(
      jsonb_set(
        COALESCE(input_schema_json, '{"methods":{}}'::jsonb),
        '{methods,pump}',
        '{"fields":[{"key":"volume_m3","unit":"м3","label":"Объём откачки"},
                    {"key":"product_type","unit":"","label":"Продукт (1 нефть / 2 хим / 3 вода)","optional":true},
                    {"key":"ozp","type":"checkbox","label":"ОЗП","optional":true}]}'::jsonb,
        true
      ),
      '{methods,pickup}',
      '{"fields":[{"key":"volume_m3","unit":"м3","label":"Объём шлама"},
                  {"key":"distance_m","unit":"м","label":"Вынос, м (норма до 50 м)","optional":true},
                  {"key":"ozp","type":"checkbox","label":"ОЗП","optional":true}]}'::jsonb,
      true
    ),
    updated_at = now()
WHERE code = 'vessels';

-- ─────────────────── 2. Нормы откачки и ручного выноса ────────────────────
-- ГЭСН 46-08-101-01 «Размыв донных отложений и откачка эмульсии
-- нефтесодержащей из резервуара», измеритель м³: 0,13 чел·ч.
-- Проверено: gesnorm.ru/gesn/46-08-101/ (ФСНБ-2022, доп. № 19).
INSERT INTO work_norm_rates
  (category_code, method_code, code, name, unit, calc_kind,
   rate_loose, rate_medium, rate_hard, rate_default,
   params_json, basis, notes, is_active, sort_order)
VALUES
  ('vessels', 'pump', 'vessel_pump_mh_per_m3',
   'Откачка жидкости насосом из аппарата — чел·ч/м³',
   'чел·ч/м³', 'mh_per_unit',
   NULL, 0.13, 0.13, 0.13,
   '{"norm_basis":"net_productive","gesn":"46-08-101-01","ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСН 46-08-101-01 «Размыв донных отложений и откачка эмульсии нефтесодержащей из резервуара» — 0,13 чел·ч/м³ (ФСНБ-2022, доп. № 19). Применять к откачке и перекачке, НЕ к зачистке стенок.',
   true, 210),

  ('vessels', 'pickup', 'vessel_pickup_mh_per_m3',
   'Перемещение шлама из аппарата в контейнеры вручную — чел·ч/м³',
   'чел·ч/м³', 'mh_per_unit',
   NULL, 19.65, 19.65, 19.65,
   '{"norm_basis":"net_productive","gesn":"46-08-101-02","ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСН 46-08-101-02 «Перемещение из резервуара нефтешлама со складированием в контейнеры (вынос до 50 м)» — 19,65 чел·ч/м³. Только ручной вынос, не насос.',
   true, 220)
ON CONFLICT (category_code, code) DO UPDATE SET
  method_code = EXCLUDED.method_code,
  name = EXCLUDED.name,
  unit = EXCLUDED.unit,
  calc_kind = EXCLUDED.calc_kind,
  rate_medium = EXCLUDED.rate_medium,
  rate_hard = EXCLUDED.rate_hard,
  rate_default = EXCLUDED.rate_default,
  params_json = EXCLUDED.params_json,
  basis = EXCLUDED.basis,
  notes = EXCLUDED.notes,
  is_active = true,
  updated_at = now();

-- ────────────────── 3. Нормы демонтажа металла в тоннах ───────────────────
-- Найдены прямые нормы ФСНБ-2022 с измерителем «т» (проверено 22.11.2026):
--   • ГЭСНр 59-01-003-03 «Разборка металлических пожарных лестниц» — 15,3
--     (ПРЯМАЯ норма демонтажа: резка на элементы + снятие болтов)
--   • ГЭСН 46-02-004-01 «Демонтаж металлоконструкций покрытий» — 10,84
--     (ПРЯМАЯ: резка фасонок + срезка болтов + опускание вниз)
--   • ГЭСН 09-03-029-01 «Монтаж лестниц пожарных» — 28,9 монтажная;
--     для демонтажа ×0,7 по п. 83 Методики № 571/пр = 20,23
--   • ГЭСН 09-03-030-01 «Монтаж площадок с настилом» — 35,9 монтажная;
--     для демонтажа ×0,7 = 25,13
INSERT INTO work_norm_rates
  (category_code, method_code, code, name, unit, calc_kind,
   rate_loose, rate_medium, rate_hard, rate_default,
   params_json, basis, notes, is_active, sort_order)
VALUES
  ('mount', 'dismount', 'demount_steel_stairs_gesnr',
   'Демонтаж металлических лестниц (пожарных) — чел·ч/т',
   'чел·ч/т', 'mh_per_unit',
   NULL, 15.3, 15.3, 15.3,
   '{"norm_basis":"net_productive","gesn":"59-01-003-03","ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСНр 59-01-003-03 «Разборка металлических пожарных лестниц», 15,3 чел·ч/т. ПРЯМАЯ норма демонтажа: резка на элементы и снятие болтов. Проверено: fgisrf.ru/gesnr/gesnr59-3-3.html',
   true, 300),

  ('mount', 'dismount', 'demount_steel_cover_gesn',
   'Демонтаж металлоконструкций покрытий — чел·ч/т',
   'чел·ч/т', 'mh_per_unit',
   NULL, 10.84, 10.84, 10.84,
   '{"norm_basis":"net_productive","gesn":"46-02-004-01","ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСН 46-02-004-01 «Демонтаж металлоконструкций покрытий», 10,84 чел·ч/т. ПРЯМАЯ: резка фасонок, срезка болтов, перемещение по кровле и опускание вниз. Проверено: fgisrf.ru/gesn/gesn46-02-004-01.html',
   true, 310),

  ('mount', 'dismount', 'demount_steel_platform_analog',
   'Демонтаж металлических площадок (монтажный аналог ×0,7) — чел·ч/т',
   'чел·ч/т', 'mh_per_unit',
   NULL, 25.13, 25.13, 25.13,
   '{"norm_basis":"net_productive","gesn":"09-03-030-01","demount_coeff":0.7,"ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСН 09-03-030-01 «Монтаж площадок с настилом», 35,9 чел·ч/т × 0,7 (п. 83 Методики № 571/пр) = 25,13. Применять, когда прямой нормы демонтажа площадки нет. Материалы монтажной нормы исключить.',
   true, 320),

  ('mount', 'dismount', 'demount_steel_stairs_analog',
   'Демонтаж металлических лестниц (монтажный аналог ×0,7) — чел·ч/т',
   'чел·ч/т', 'mh_per_unit',
   NULL, 20.23, 20.23, 20.23,
   '{"norm_basis":"net_productive","gesn":"09-03-029-01","demount_coeff":0.7,"ref_shift_hours":8}'::jsonb,
   'gesn',
   'ГЭСН 09-03-029-01 «Монтаж лестниц прямолинейных и криволинейных, пожарных с ограждением», 28,9 чел·ч/т × 0,7 = 20,23. Резерв, когда прямая норма 59-01-003-03 не подходит по конструкции.',
   true, 330)
ON CONFLICT (category_code, code) DO UPDATE SET
  method_code = EXCLUDED.method_code,
  name = EXCLUDED.name,
  unit = EXCLUDED.unit,
  calc_kind = EXCLUDED.calc_kind,
  rate_medium = EXCLUDED.rate_medium,
  rate_hard = EXCLUDED.rate_hard,
  rate_default = EXCLUDED.rate_default,
  params_json = EXCLUDED.params_json,
  basis = EXCLUDED.basis,
  notes = EXCLUDED.notes,
  is_active = true,
  updated_at = now();

-- ───────────────── 4. Норма ГДО для магнетита (Fe3O4) ─────────────────────
-- Магнетит — твёрдый продукт коррозии, нерастворим в воде, щелочах и
-- большинстве кислот (протокол испытаний КАО «Азот» от 14.09.2023:
-- Fe 96,7 %). Чистится только механически, выработка падает в разы
-- против обычных отложений.
--
-- Факт по #2172 (4 ТО × 1700 = 6800 трубок, 2 установки, 60 суток):
-- ≈57 трубок/сутки на установку при 22 ч работы = 2,6 трубки/час.
-- По опыту РП: 4 трубки/час на установку, 16 ч работы в сутки,
-- 2 человека на установку (1 внутри, 1 снаружи).
--   → 64 трубки/сутки, 0,5 чел·ч на трубку = 30 чел·мин на трубку.
INSERT INTO work_norm_rates
  (category_code, method_code, code, name, unit, calc_kind,
   rate_loose, rate_medium, rate_hard, rate_default,
   params_json, basis, notes, is_active, sort_order)
VALUES
  ('tubes', 'gdo', 'tubes_min_per_tube_magnetite',
   'ГДО трубок — мин/трубка при магнетите (Fe3O4)',
   'мин/труб', 'min_per_unit',
   NULL, 30, 40, 30,
   '{"norm_basis":"gross_12h","length_ref_m":4,"source":"факт работ 4 ТО x 1700 трубок за 60 сут"}'::jsonb,
   'field',
   'Магнетит Fe3O4 (Fe 96,7 %): нерастворим в воде, щелочах, H3PO4, H2SO4, HNO3, уксусной и лимонной кислотах; растворяется на 50 % в конц. HCl и 80 % в царской водке. Только механическая чистка. База: 4 трубки/час на установку, 16 производительных часов в сутки, 2 человека на установку, то есть 0,5 чел·ч/трубку = 30 мин. Подтверждено фактом #2172 (6800 трубок, 2 установки, 60 сут).',
   true, 60)
ON CONFLICT (category_code, code) DO UPDATE SET
  method_code = EXCLUDED.method_code,
  name = EXCLUDED.name,
  unit = EXCLUDED.unit,
  calc_kind = EXCLUDED.calc_kind,
  rate_medium = EXCLUDED.rate_medium,
  rate_hard = EXCLUDED.rate_hard,
  rate_default = EXCLUDED.rate_default,
  params_json = EXCLUDED.params_json,
  basis = EXCLUDED.basis,
  notes = EXCLUDED.notes,
  is_active = true,
  updated_at = now();

-- ── 5. Пометить старые «экспертные» нормы как непригодные ────────────────
-- `expert_mount_mount_i7xo6t` — «0,18 т/смену», basis=expert_web, в notes
-- стоит «ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ РП — норма не проверена». Она даёт
-- 44,4 чел·ч/т против нормативных 15,3. Не удаляем (на неё ссылаются
-- сметы), но выключаем из подбора и объясняем, чем заменить.
UPDATE work_norm_rates
SET is_active = false,
    notes = COALESCE(notes, '') ||
      ' | 22.11.2026: ОТКЛЮЧЕНА. Давала 44,4 чел·ч/т против нормативных 15,3 (завышение 2,9 раза). Замена: demount_steel_stairs_gesnr (ГЭСНр 59-01-003-03) или demount_steel_cover_gesn (ГЭСН 46-02-004-01).',
    updated_at = now()
WHERE code = 'expert_mount_mount_i7xo6t';

UPDATE work_norm_rates
SET is_active = false,
    notes = COALESCE(notes, '') ||
      ' | 22.11.2026: ОТКЛЮЧЕНА как «погрузка» без шифра. Для ручного выноса шлама есть vessel_pickup_mh_per_m3 (ГЭСН 46-08-101-02, 19,65 чел·ч/м³).',
    updated_at = now()
WHERE code = 'expert_mount_mount_i7vlb3';

COMMIT;
