-- V530: аудит действий модуля
--
-- Раздел 27 архитектуры: фиксируем вход мастера, открытие/закрытие смены, отметки,
-- попытки лица, алкотест, пропуск обязательного теста, ранний уход, force close,
-- решения РП, действия администратора, снятие блока, изменение состава/геозоны,
-- синхронизацию и конфликты.
--
-- Для каждого события: кто, когда, с какого устройства, какой объект,
-- старое и новое значение, причина.
--
-- Таблица только на запись: обновлений и удалений быть не должно. Это журнал
-- доказательств, а не кэш. Чистка — только по сроку хранения, отдельной политикой.

CREATE TABLE IF NOT EXISTS public.attendance_audit (
  id          BIGSERIAL PRIMARY KEY,

  actor_id    INTEGER REFERENCES public.users(id),
  actor_role  VARCHAR(32),
  action      VARCHAR(64) NOT NULL,

  work_id     INTEGER,
  device_id   BIGINT,
  employee_id INTEGER,

  subject     VARCHAR(120),
  old_value   JSONB,
  new_value   JSONB,
  reason      TEXT,

  ip          VARCHAR(64),
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attendance_audit_at
  ON public.attendance_audit (at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_audit_work
  ON public.attendance_audit (work_id, at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_audit_actor
  ON public.attendance_audit (actor_id, at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_audit_action
  ON public.attendance_audit (action, at DESC);

COMMENT ON TABLE public.attendance_audit IS
  'Attendance 3.0: журнал действий модуля. Только запись; правок и удалений не предполагает. V530';
COMMENT ON COLUMN public.attendance_audit.old_value IS
  'Состояние до действия. Нужно, чтобы разобрать спор без реконструкции.';
COMMENT ON COLUMN public.attendance_audit.reason IS
  'Основание действия, если оно требует обоснования (снятие блока, отклонение, force close).';
