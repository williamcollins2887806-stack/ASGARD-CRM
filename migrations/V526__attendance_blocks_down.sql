-- V526 down: откат блокировок.

DROP INDEX IF EXISTS public.ux_attendance_blocks_one_active;
DROP INDEX IF EXISTS public.idx_attendance_blocks_active;
DROP TABLE IF EXISTS public.attendance_blocks;
