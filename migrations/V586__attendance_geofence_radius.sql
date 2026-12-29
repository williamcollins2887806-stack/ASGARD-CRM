-- V586: радиус геозоны выхода на смену.
-- Потолок 100 м снят. Допустимо 1..1000 м, значение по умолчанию — 500 м.
-- Уже сохранённые зоны не переписываем: у них свой записанный радиус.

ALTER TABLE public.attendance_geofences
  DROP CONSTRAINT IF EXISTS attendance_geofences_radius_chk;

ALTER TABLE public.attendance_geofences
  ALTER COLUMN radius_m SET DEFAULT 500;

ALTER TABLE public.attendance_geofences
  ADD CONSTRAINT attendance_geofences_radius_chk
  CHECK (radius_m > 0 AND radius_m <= 1000);

COMMENT ON TABLE public.attendance_geofences IS
  'Attendance 3.0: центр и радиус геозоны объекта. Радиус 1..1000 м, по умолчанию 500. Источник адреса — sites. V586';

COMMENT ON COLUMN public.attendance_geofences.radius_m IS
  'Радиус в метрах, 1..1000. По умолчанию 500. Ограничение в БД, не только в UI.';
