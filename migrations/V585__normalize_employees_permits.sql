-- V585: нормализовать employees.permits — объект {} → массив [].
-- Живой дефект 25.12.2026 (беседа 1293): у сотрудника id 10242
-- employees.permits = {} вместо массива. Запрос модели
-- `jsonb_array_elements(e.permits)` падал с «cannot extract elements from an object».
-- Реальный реестр допусков — employee_permits + permit_types; это поле легаси.
UPDATE public.employees
   SET permits = '[]'::jsonb
 WHERE permits IS NOT NULL
   AND jsonb_typeof(permits) = 'object'
   AND permits = '{}'::jsonb;
