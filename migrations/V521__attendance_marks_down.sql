-- V521 down: откат сырого журнала отметок.
-- Приборы и порядок: сначала зависимые индексы, затем таблица.
-- Ссылки из других таблиц модуля (attendance_reviews и т.п.) не создают FK на эту
-- таблицу, поэтому отдельных ограничений снимать не нужно.

DROP INDEX IF EXISTS public.idx_attendance_marks_alco_gap;
DROP INDEX IF EXISTS public.idx_attendance_marks_day;
DROP INDEX IF EXISTS public.idx_attendance_marks_status_time;
DROP INDEX IF EXISTS public.idx_attendance_marks_employee_time;
DROP INDEX IF EXISTS public.idx_attendance_marks_work_time;

DROP TABLE IF EXISTS public.attendance_marks;
