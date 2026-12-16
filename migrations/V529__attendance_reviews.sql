-- V529: решения РП и администратора по отметкам
--
-- Очередь разбора — не «галочка подтверждено», а запись с автором, временем,
-- основанием и прежним/новым статусом. Без этого через месяц нельзя ответить
-- на вопрос «почему этому человеку поставили часы».
--
-- Кто что решает (раздел 25–26 архитектуры):
--   РП    — GPS-исключения: подтвердить / отклонить, с причиной
--   админ — ошибки бригады, биометрия, блокировки, перевыдача тикета
--
-- РП НЕ может: подтвердить обязательный алкотест, снять алкоблок, подменить
-- сотрудника. Эти действия проверяются на уровне API, здесь — только след.

CREATE TABLE IF NOT EXISTS public.attendance_reviews (
  id           BIGSERIAL PRIMARY KEY,

  subject_type VARCHAR(16) NOT NULL DEFAULT 'mark',
  subject_id   BIGINT NOT NULL,

  work_id      INTEGER REFERENCES public.works(id),

  decision     VARCHAR(24) NOT NULL,
  reason       TEXT,

  from_status  VARCHAR(24),
  to_status    VARCHAR(24),

  decided_by   INTEGER REFERENCES public.users(id),
  decided_role VARCHAR(32),
  decided_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT attendance_reviews_subject_chk CHECK (
    subject_type IN ('mark', 'block', 'consent', 'face', 'ticket', 'shift')
  ),
  CONSTRAINT attendance_reviews_decision_chk CHECK (
    decision IN (
      'approve', 'reject', 'bind_and_retry', 'lift_block',
      'reissue_ticket', 'enroll_face', 'false_error', 'note'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_attendance_reviews_subject
  ON public.attendance_reviews (subject_type, subject_id, decided_at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_reviews_work
  ON public.attendance_reviews (work_id, decided_at DESC);

COMMENT ON TABLE public.attendance_reviews IS
  'Attendance 3.0: решения РП и админа по отметкам, блокам, согласиям. Автор, основание, прежний и новый статус. V529';
COMMENT ON COLUMN public.attendance_reviews.from_status IS
  'Статус до решения. Хранится, чтобы действие было обратимо и объяснимо.';
COMMENT ON COLUMN public.attendance_reviews.reason IS
  'Основание решения. Для отклонения и снятия блока обязательно (проверяется в API).';
