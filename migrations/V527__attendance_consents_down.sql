-- V527 down: откат согласий.

DROP INDEX IF EXISTS public.ux_attendance_consent_docs_current;
DROP TABLE IF EXISTS public.attendance_consent_docs;

DROP INDEX IF EXISTS public.idx_attendance_consents_active;
DROP TABLE IF EXISTS public.attendance_consents;
