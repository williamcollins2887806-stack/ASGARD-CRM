-- V529 down: откат решений.

DROP INDEX IF EXISTS public.idx_attendance_reviews_work;
DROP INDEX IF EXISTS public.idx_attendance_reviews_subject;
DROP TABLE IF EXISTS public.attendance_reviews;
