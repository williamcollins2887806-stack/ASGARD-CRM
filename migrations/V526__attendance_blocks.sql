-- V526: блокировка на 24 часа после положительного алкотеста
--
-- Раздел 11 архитектуры: «Нетрезв» → блок 24 часа. Снимает ТОЛЬКО администратор
-- с причиной и записью в аудит. Мастер и РП снять не могут.
--
-- Таймер считается от expires_at, а не от момента показа: перезагрузка планшета
-- не должна сбрасывать отсчёт. Устройство, работающее офлайн, считает остаток
-- локально, затем сверяет с сервером.
--
-- Одна активная блокировка на сотрудника: два блока одновременно — это баг,
-- а не «двойная строгость».

CREATE TABLE IF NOT EXISTS public.attendance_blocks (
  id             BIGSERIAL PRIMARY KEY,

  employee_id    INTEGER NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_id        INTEGER REFERENCES public.works(id),

  reason         VARCHAR(24) NOT NULL DEFAULT 'alco',
  source_mark_id BIGINT REFERENCES public.attendance_marks(id) ON DELETE SET NULL,

  starts_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at     TIMESTAMPTZ NOT NULL,

  lifted_by      INTEGER REFERENCES public.users(id),
  lifted_at      TIMESTAMPTZ,
  lift_reason    TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT attendance_blocks_reason_chk CHECK (reason IN ('alco', 'manual')),
  CONSTRAINT attendance_blocks_window_chk CHECK (expires_at > starts_at)
);

-- Активная блокировка: ищем по сотруднику среди непогашенных.
CREATE INDEX IF NOT EXISTS idx_attendance_blocks_active
  ON public.attendance_blocks (employee_id, expires_at DESC)
  WHERE lifted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_attendance_blocks_one_active
  ON public.attendance_blocks (employee_id)
  WHERE lifted_at IS NULL;

COMMENT ON TABLE public.attendance_blocks IS
  'Attendance 3.0: блокировка выхода на смену. Положительный алкотест — 24 ч. Снимает только админ с причиной. V526';
COMMENT ON COLUMN public.attendance_blocks.expires_at IS
  'Конец блокировки. Таймер на устройстве считается ОТ этого поля, переживает перезагрузку.';
COMMENT ON COLUMN public.attendance_blocks.lift_reason IS
  'Причина снятия. Пустой быть не может — проверяется на уровне API и пишется в аудит.';
