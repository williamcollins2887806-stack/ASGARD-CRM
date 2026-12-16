-- V522 down: откат таблицы устройств.

ALTER TABLE IF EXISTS public.attendance_marks
  DROP CONSTRAINT IF EXISTS attendance_marks_device_fk;

DROP INDEX IF EXISTS public.idx_attendance_devices_work;
DROP TABLE IF EXISTS public.attendance_devices;
