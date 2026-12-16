-- V494 down: убрать поля карточки гостя.
--
-- Внимание: данные организации/должности/телефона будут потеряны.
-- Откат нужен только при полном отказе от карточки гостя.

BEGIN;

ALTER TABLE meeting_guests
  DROP COLUMN IF EXISTS organization,
  DROP COLUMN IF EXISTS position,
  DROP COLUMN IF EXISTS phone;

COMMIT;
