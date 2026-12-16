-- V525 down: откат алкотеста.

DROP INDEX IF EXISTS public.idx_alco_tickets_status;
DROP INDEX IF EXISTS public.ux_alco_tickets_active_per_employee;
DROP TABLE IF EXISTS public.alco_tickets;

DROP INDEX IF EXISTS public.idx_alco_seeds_active;
DROP TABLE IF EXISTS public.alco_seeds;
