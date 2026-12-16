-- V539: личная настройка подтверждений Мимира (этап 29, 01.12.2026).
--
-- ЗАЧЕМ. Заказчик: «настройка чтобы Мимир не спрашивал разрешение на создание,
-- а спрашивал только если удаляем или отправляем, и чтобы не спрашивал вообще
-- ничего». Режим личный, а не общий: у директора и у РП разный уровень доверия
-- к агенту.
--
-- ЗНАЧЕНИЯ:
--   always     — спрашивать всё (по умолчанию; поведение до этой миграции)
--   write_only — не спрашивать создание, спрашивать удаление и отправку
--   never      — не спрашивать ничего
--
-- DEFAULT 'always' намеренно: новая колонка не должна менять поведение у тех,
-- кто ничего не настраивал. Менять режим — осознанное действие человека.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS mimir_confirm_mode varchar(16) NOT NULL DEFAULT 'always';

-- Ограничение на значения: неизвестный режим — это ошибка кода, а не данных.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_mimir_confirm_mode_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_mimir_confirm_mode_check
      CHECK (mimir_confirm_mode IN ('always', 'write_only', 'never'));
  END IF;
END $$;

COMMENT ON COLUMN users.mimir_confirm_mode IS
  'Мимир: когда спрашивать подтверждение — always (всё), write_only (только удаление и отправка), never (никогда). Этап 29, 01.12.2026.';
