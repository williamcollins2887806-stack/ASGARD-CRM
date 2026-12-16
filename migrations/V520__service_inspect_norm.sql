-- V520__service_inspect_norm.sql
--
-- Категория `service` (Обследование, дефектовка, диагностика) не имела НИ ОДНОЙ
-- нормы. Позиция с ней не считалась ни при каких данных: `previewCalc`
-- отвечал «Нет подходящей нормы: объём в шт, а нормы этой категории заданы в
-- другой единице», и РП оставалось только вписывать часы руками.
--
-- На проде такие позиции есть: #2174 «Обследование/дефектовка оборудования
-- (муфта/клапан) — 1 шт, 40 ч» — часы проставлены вручную, нормы под ними нет.
--
-- Что делаем: заводим одну экспертную норму на объект обследования и схему
-- полей, чтобы карточка показала поле «Сколько объектов». Значение — 4 чел·ч
-- на объект (полсмены на осмотр и дефектовку одного узла с оформлением
-- ведомости). Это ОРИЕНТИР, basis='expert', а не ГЭСН: обследование не
-- нормируется сборниками. РП вправе перебить часы вручную — так и задумано.
--
-- Транзакцию открывает раннер: свой BEGIN дал бы вложенность.

INSERT INTO work_norm_rates
  (category_code, method_code, code, name, unit, calc_kind,
   rate_loose, rate_medium, rate_hard, rate_default,
   crew_json, params_json, basis, notes, is_active, sort_order)
VALUES
  ('service', 'inspect', 'service_inspect_mh', 'Обследование / дефектовка — чел·ч на объект',
   'чел·ч/шт', 'mh_per_unit', 3, 4, 6, 4,
   '{"master":0,"exec":1,"observer_rule":"none"}'::jsonb,
   '{"base_value":4,"ref_shift_hours":8}'::jsonb,
   'expert',
   'V520: ориентир 4 чел·ч на объект (полсмены на осмотр и дефектовку одного узла). Сборниками не нормируется — РП правит по факту.',
   true, 10)
ON CONFLICT (category_code, code) DO UPDATE SET
  method_code  = EXCLUDED.method_code,
  name         = EXCLUDED.name,
  unit         = EXCLUDED.unit,
  calc_kind    = EXCLUDED.calc_kind,
  rate_loose   = EXCLUDED.rate_loose,
  rate_medium  = EXCLUDED.rate_medium,
  rate_hard    = EXCLUDED.rate_hard,
  rate_default = EXCLUDED.rate_default,
  crew_json    = EXCLUDED.crew_json,
  params_json  = EXCLUDED.params_json,
  basis        = EXCLUDED.basis,
  notes        = EXCLUDED.notes,
  is_active    = EXCLUDED.is_active,
  sort_order   = EXCLUDED.sort_order;

-- Схема полей: карточка рисует из неё «Сколько объектов».
UPDATE work_norm_categories
   SET input_schema_json = '{
     "methods": {
       "inspect": {"fields": [
         {"key": "qty", "unit": "шт", "label": "Объектов обследования"}
       ]}
     }
   }'::jsonb
 WHERE code = 'service';

-- `primary_rate_code` метода — чтобы расчёт брал эту норму, а не искал
-- подходящую по единице.
UPDATE work_norm_categories
   SET methods_json = '[
     {"code": "inspect", "label": "Обследование, дефектовка, диагностика",
      "volume_unit": "шт", "derived_metric": "mh_per_unit",
      "primary_rate_code": "service_inspect_mh"}
   ]'::jsonb
 WHERE code = 'service';
