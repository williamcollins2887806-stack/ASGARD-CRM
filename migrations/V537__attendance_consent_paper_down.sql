-- V537 down: откат бумажного согласия
-- ──────────────────────────────────────────────────────────────────────────────
-- ВНИМАНИЕ: откат удаляет признак source/marked_by. Строки согласий остаются,
-- но отличить бумагу от подписи в приложении больше не получится, и
-- «кто отметил» будет потеряно. Если в системе уже есть бумажные отметки,
-- их придётся восстановить вручную по бумажным носителям.

DROP INDEX IF EXISTS idx_attendance_consents_paper;

ALTER TABLE public.attendance_consents
  DROP CONSTRAINT IF EXISTS attendance_consents_source_check;

ALTER TABLE public.attendance_consents
  DROP COLUMN IF EXISTS marked_by,
  DROP COLUMN IF EXISTS source;

DELETE FROM public.migrations WHERE name = 'V537__attendance_consent_paper';
