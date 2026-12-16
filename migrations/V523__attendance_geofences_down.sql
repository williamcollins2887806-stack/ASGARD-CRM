-- V523 down: откат геозон.

DROP INDEX IF EXISTS public.idx_attendance_geofences_site;
DROP TABLE IF EXISTS public.attendance_geofences;
