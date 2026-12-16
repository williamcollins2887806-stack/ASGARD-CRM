-- V519__fix_fouling_direction_and_missing_schemas.sql
--
-- Две связанные правки справочника норм.
--
-- ═══ 1. Направление выработки по загрязнению ═══════════════════════════════
-- Три нормы «выработка в смену» имели СРЕДНЕЕ значение ВЫШЕ лёгкого, то есть
-- на «средних» отложениях часов выходило МЕНЬШЕ, чем на «лёгких». Это не
-- косметика: часы идут в ФОТ и в срок, а РП выбирает загрязнение ПОСЛЕ
-- метода и видит, что «стало легче».
--
-- Замер (100 м², прод-данные, до правки):
--   avo/outer      L=55.00  M=149.02  H=18.00  → 15 / 5 / 44 чел·ч
--   boilers/mech   L=15.00  M=50.00   H=5.00   → 53 / 16 / 160 чел·ч
--   towers/tower   L=40.00  M=54.44   H=15.00  → 20 / 15 / 53 чел·ч
--
-- Средние значения — след калибровки 07.11.2026 (см. src/services/
-- norm-calibrate.js: ставка `boiler_mech_m2_shift` уезжала с 10 до 402.56
-- м²/смену и потом «чинилась» вручную). Возвращаем средние к исходным
-- значениям авторов норм (V309 / V314) — выработка снова монотонна:
-- лёгкие > средние > тяжёлые.
--
-- Источники:
--   V309:185  avo_m2_shift          L=55 M=35 H=18
--   V314:188  boiler_mech_m2_shift  L=15 M=10 H=5
--   V309:228  tower_m2_shift        L=40 M=25 H=15
--
-- Средние берём из исходников. Лёгкие/тяжёлые НЕ трогаем: они и так
-- монотонны относительно исходных средних, а менять сразу два числа —
-- значит потерять след калибровки.
--
-- Транзакцию открывает раннер (tools/migrate_targeted.js или
-- migrations/run.js): свой BEGIN здесь дал бы вложенность и WARNING.

-- ── 1a. АВО, наружная очистка ───────────────────────────────────────────────
-- У `pipelines`, `repair_weld` и `service` поля `input_schema_json` не было
-- вовсе. Карточка рисует дополнительные поля ИЗ схемы, поэтому у этих
-- категорий их не было нигде: все пять видов по трубопроводам отвечали
-- «Укажите Ду, мм», сварка — «Укажите число стыков», такелаж — «Укажите
-- число подъёмов». 13 услуг из 42 были недостижимы из ведомости.
--
-- Схемы повторяют ровно то, что требует `physicalInputError` в
-- src/services/work-norms.js (там эти требования уже зашиты в код), плюс
-- `volume_unit` из `methods_json`, чтобы фронт знал, что вводится в колонке
-- «Сколько».

-- ── 1a. АВО, наружная очистка ───────────────────────────────────────────────
UPDATE work_norm_rates
   SET rate_medium = 35,
       notes = COALESCE(notes, '') ||
         ' | V519: rate_medium 149.02 → 35 (исходник V309) — выработка снова падает с ростом загрязнения'
 WHERE code = 'avo_m2_shift'
   AND category_code = 'avo'
   AND rate_medium IS DISTINCT FROM 35;

-- ── 1b. Котёл, механика ─────────────────────────────────────────────────────
UPDATE work_norm_rates
   SET rate_medium = 10,
       notes = COALESCE(notes, '') ||
         ' | V519: rate_medium 50 → 10 (исходник V314) — выработка снова падает с ростом загрязнения'
 WHERE code = 'boiler_mech_m2_shift'
   AND category_code = 'boilers'
   AND rate_medium IS DISTINCT FROM 10;

-- ── 1c. Градирня ────────────────────────────────────────────────────────────
UPDATE work_norm_rates
   SET rate_medium = 25,
       notes = COALESCE(notes, '') ||
         ' | V519: rate_medium 54.44 → 25 (исходник V309) — выработка снова падает с ростом загрязнения'
 WHERE code = 'tower_m2_shift'
   AND category_code = 'towers_hvac'
   AND rate_medium IS DISTINCT FROM 25;

-- ── 2. Схемы полей ──────────────────────────────────────────────────────────
-- Трубопроводы: длина + Ду обязательны для всех методов (так в коде:
-- `physicalInputError` требует dn_mm безусловно). Опрессовке нужен P.
UPDATE work_norm_categories
   SET input_schema_json = '{
     "methods": {
       "chem_ops": {"fields": [
         {"key": "length_m", "unit": "м", "label": "Длина контура"},
         {"key": "dn_mm",    "unit": "мм", "label": "Ду"},
         {"key": "circuit_m3", "unit": "м³", "label": "Объём контура", "optional": true},
         {"key": "cycles", "unit": "шт", "label": "Циклы промывки", "optional": true}
       ]},
       "pickle": {"fields": [
         {"key": "length_m", "unit": "м", "label": "Длина"},
         {"key": "dn_mm",    "unit": "мм", "label": "Ду"}
       ]},
       "aspo": {"fields": [
         {"key": "length_m", "unit": "м", "label": "Длина"},
         {"key": "dn_mm",    "unit": "мм", "label": "Ду"}
       ]},
       "hydro": {"fields": [
         {"key": "length_m", "unit": "м", "label": "Длина"},
         {"key": "dn_mm",    "unit": "мм", "label": "Ду"}
       ]},
       "hydrotest": {"fields": [
         {"key": "length_m",         "unit": "м",   "label": "Длина контура"},
         {"key": "dn_mm",            "unit": "мм",  "label": "Ду"},
         {"key": "test_pressure_mpa", "unit": "МПа", "label": "P испытания", "optional": true}
       ]}
     }
   }'::jsonb
 WHERE code = 'pipelines';

-- Ремонт и сварка: стыки, площадь пластин, число пластин, точки, ОЗП.
--
-- ── Почему поля ДУБЛИРУЮТ уже объявленные (25.11.2026) ──────────────────────
-- `SET input_schema_json = '...'` ПЕРЕЗАПИСЫВАЕТ схему целиком. Первая
-- версия миграции оставила у `compabloc` только площадь, у `plates_pack` —
-- только число пластин, у `weld` — стыки и Ду: потерялись `plates_in_pack`,
-- `qty`, `length_m`, `circuit_m3`, `cycles`, которые уже были в V314.
-- Позиции, где объём задан пакетами или метрами шва, начали просить
-- недостающее поле. Нашёл верификатор 25.11 — дописываем утраченное.
UPDATE work_norm_categories
   SET input_schema_json = '{
     "methods": {
       "weld": {"fields": [
         {"key": "joints", "unit": "шт", "label": "Стыков / швов"},
         {"key": "dn_mm",  "unit": "мм", "label": "Ду"},
         {"key": "length_m", "unit": "м", "label": "Длина шва", "optional": true}
       ]},
       "compabloc": {"fields": [
         {"key": "surface_m2", "unit": "м²", "label": "Площадь пластин"},
         {"key": "plates_count", "unit": "шт", "label": "Число пластин", "optional": true},
         {"key": "qty", "unit": "шт", "label": "Аппаратов", "optional": true}
       ]},
       "plates_pack": {"fields": [
         {"key": "plates_count", "unit": "шт", "label": "Число пластин"},
         {"key": "plates_in_pack", "unit": "шт", "label": "Пластин в пакете", "optional": true},
         {"key": "surface_m2", "unit": "м²", "label": "Площадь пластин", "optional": true},
         {"key": "qty", "unit": "шт", "label": "Пакетов", "optional": true}
       ]},
       "cutting": {"fields": [
         {"key": "length_m",    "unit": "м",  "label": "Длина реза"},
         {"key": "thickness_mm", "unit": "мм", "label": "Толщина", "optional": true}
       ]},
       "fire_works": {"fields": [
         {"key": "points", "unit": "шт", "label": "Огневых точек"},
         {"key": "ozp", "type": "checkbox", "label": "ОЗП (наблюдающий)", "optional": true}
       ]},
       "blast": {"fields": [
         {"key": "surface_m2", "unit": "м²", "label": "Площадь очистки"}
       ]}
     }
   }'::jsonb
 WHERE code = 'repair_weld';
