-- V528: смены мастера и закрытие
--
-- Смена ≠ вход (ADR-4). Мастер входит, потом отдельно нажимает «Начать смену».
-- Logout смену не закрывает: строка остаётся открытой, таймер идёт от started_at.
--
-- Закрытие бывает двух видов (раздел 16 архитектуры):
--   normal — все допущенные прошли повторную проверку
--   forced — мастер закрыл принудительно после предупреждения
--
-- При forced НЕ подставляем фиктивное время ухода: unverified_json хранит
-- список тех, кто не прошёл повторную отметку, с причиной. Это доказательство
-- для разбора, а не «закрыли и забыли».
--
-- Одна открытая смена на объект: два мастера одновременно на одном объекте — это
-- либо передача смены (тогда первая закрывается), либо ошибка.

CREATE TABLE IF NOT EXISTS public.attendance_shifts (
  id              BIGSERIAL PRIMARY KEY,

  work_id         INTEGER NOT NULL REFERENCES public.works(id),
  master_id       INTEGER REFERENCES public.users(id),
  device_id       BIGINT REFERENCES public.attendance_devices(id) ON DELETE SET NULL,

  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at       TIMESTAMPTZ,
  close_mode      VARCHAR(16),

  accepted_count  INTEGER NOT NULL DEFAULT 0,
  unverified_json JSONB NOT NULL DEFAULT '[]'::jsonb,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT attendance_shifts_mode_chk CHECK (
    close_mode IS NULL OR close_mode IN ('normal', 'forced')
  )
);

-- Открытая смена объекта: ровно одна.
CREATE UNIQUE INDEX IF NOT EXISTS ux_attendance_shifts_open_per_work
  ON public.attendance_shifts (work_id)
  WHERE closed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_attendance_shifts_work_time
  ON public.attendance_shifts (work_id, started_at DESC);

COMMENT ON TABLE public.attendance_shifts IS
  'Attendance 3.0: смена мастера. Вход в систему ≠ старт смены. Logout смену не закрывает. V528';
COMMENT ON COLUMN public.attendance_shifts.unverified_json IS
  'При forced-закрытии: [{employee_id, fio, reason}]. Фиктивное время ухода не подставляется.';
COMMENT ON COLUMN public.attendance_shifts.close_mode IS
  'normal — все прошли повторную проверку; forced — закрыто принудительно после предупреждения.';

-- ─────────────────────────────────────────────────────────────────────────────
-- Связь журнала отметок со сменой: чтобы закрытие смены могло отобрать
-- «кто был допущен в эту смену», не угадывая по времени.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.attendance_marks
  ADD COLUMN IF NOT EXISTS shift_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'attendance_marks_shift_fk'
  ) THEN
    ALTER TABLE public.attendance_marks
      ADD CONSTRAINT attendance_marks_shift_fk
      FOREIGN KEY (shift_id) REFERENCES public.attendance_shifts(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_attendance_marks_shift
  ON public.attendance_marks (shift_id)
  WHERE shift_id IS NOT NULL;

COMMENT ON COLUMN public.attendance_marks.shift_id IS
  'Смена мастера, в рамках которой создана отметка. Нужна для повторной проверки при закрытии. V528';
