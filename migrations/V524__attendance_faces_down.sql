-- V524 down: откат шаблонов лиц и версий состава.

DROP TRIGGER IF EXISTS trg_attendance_bump_brigade ON public.employee_assignments;
DROP FUNCTION IF EXISTS public.attendance_bump_brigade_version();

DROP INDEX IF EXISTS public.idx_attendance_faces_employee;
DROP INDEX IF EXISTS public.idx_attendance_faces_active;
DROP TABLE IF EXISTS public.attendance_faces;

DROP TABLE IF EXISTS public.attendance_brigade_versions;
