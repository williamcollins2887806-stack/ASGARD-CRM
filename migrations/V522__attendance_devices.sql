-- V522: планшеты мастера (устройства объекта)
--
-- Планшет — общий терминал конкретного объекта, привязанный администратором.
-- Мастер не выбирает объект при каждой отметке: объект берётся из привязки
-- устройства и состава работ CRM.
--
-- Безопасность (раздел 32 архитектуры):
--   * token_hash — sha256 токена, сам токен на сервере не хранится;
--   * revoked_at — отзыв устройства (украли/списали). После отзыва следующий
--     старт приложения стирает локальный кэш биометрии;
--   * kiosk_lock — устройство обязано работать в kiosk-режиме;
--   * model_id — какую модель считает это устройство, чтобы сервер не смешал
--     эмбеддинги разных моделей (ADR-2).

CREATE TABLE IF NOT EXISTS public.attendance_devices (
  id            BIGSERIAL PRIMARY KEY,

  work_id       INTEGER NOT NULL REFERENCES public.works(id),
  name          VARCHAR(120) NOT NULL,

  token_hash    VARCHAR(64) NOT NULL,
  model_id      VARCHAR(64),
  app_version   VARCHAR(40),

  kiosk_lock    BOOLEAN NOT NULL DEFAULT TRUE,
  last_sync_at  TIMESTAMPTZ,
  last_seen_ip  VARCHAR(64),

  created_by    INTEGER REFERENCES public.users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at    TIMESTAMPTZ,
  revoke_reason TEXT,

  CONSTRAINT attendance_devices_token_key UNIQUE (token_hash)
);

CREATE INDEX IF NOT EXISTS idx_attendance_devices_work
  ON public.attendance_devices (work_id)
  WHERE revoked_at IS NULL;

-- FK из журнала отметок на устройство. В V521 колонка device_id создана без
-- ссылки, потому что таблица устройств появляется только здесь.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'attendance_marks_device_fk'
  ) THEN
    ALTER TABLE public.attendance_marks
      ADD CONSTRAINT attendance_marks_device_fk
      FOREIGN KEY (device_id) REFERENCES public.attendance_devices(id)
      ON DELETE SET NULL;
  END IF;
END $$;

COMMENT ON TABLE public.attendance_devices IS
  'Attendance 3.0: планшеты мастера, привязанные к объекту. Токен хранится только хешем. V522';
COMMENT ON COLUMN public.attendance_devices.token_hash IS
  'sha256 от device-token. Исходный токен живёт только на устройстве.';
COMMENT ON COLUMN public.attendance_devices.model_id IS
  'Модель распознавания, которую считает это устройство. Сервер не смешивает model_id (ADR-2).';
COMMENT ON COLUMN public.attendance_devices.revoked_at IS
  'Отзыв устройства. При отзыве локальный кэш биометрии стирается на следующем старте.';
