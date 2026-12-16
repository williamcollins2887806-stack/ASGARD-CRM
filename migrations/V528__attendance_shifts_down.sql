-- V528 down: откат смен.

ALTER TABLE IF EXISTS public.attendance_marks
  DROP CONSTRAINT IF EXISTS attendance_marks_shift_fk;

DROP INDEX IF EXISTS public.idx_attendance_marks_shift;

ALTER TABLE IF EXISTS public.attendance_marks
  DROP COLUMN IF EXISTS shift_id;

DROP INDEX IF EXISTS public.idx_attendance_shifts_work_time;
DROP INDEX IF EXISTS public.ux_attendance_shifts_open_per_work;
DROP TABLE IF EXISTS public.attendance_shifts;
