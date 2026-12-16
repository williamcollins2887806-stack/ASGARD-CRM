-- V530 down: откат журнала аудита.

DROP INDEX IF EXISTS public.idx_attendance_audit_action;
DROP INDEX IF EXISTS public.idx_attendance_audit_actor;
DROP INDEX IF EXISTS public.idx_attendance_audit_work;
DROP INDEX IF EXISTS public.idx_attendance_audit_at;
DROP TABLE IF EXISTS public.attendance_audit;
