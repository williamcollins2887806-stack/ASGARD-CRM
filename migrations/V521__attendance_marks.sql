-- V521: сырой журнал доказательств отметок (Attendance 3.0)
--
-- Ключевая мысль (ADR-3): нажатие кнопки не равно принятым часам.
-- Здесь лежит ВСЁ, что прислало устройство: кадр, GPS, попытки лица,
-- результат алкотеста, ошибки. Даже если отметка отклонена.
--
-- В табель (field_checkins) запись попадает только после проверок —
-- через attendance_marks.field_checkin_id.
--
-- Идемпотентность: client_uuid присылает устройство (UUIDv4). Повторная
-- отправка того же UUID НЕ создаёт новую запись и возвращает прежний вердикт.
--
-- Статусы:
--   local_pending       на устройстве, до сервера не дошло (только в ответе)
--   accepted            все проверки пройдены, материализовано в табель
--   needs_review        нужно решение РП (GPS) —
--   error_not_in_crew   сотрудник не в бригаде, нужен администратор
--   error_face          лицо не совпало / нет шаблона / нет согласия
--   rejected            отклонено вручную
--   duplicate           уже была принятая отметка за этот день
--   alco_required       обязательный алкотест не завершён
--   alco_positive       положительный результат, день без часов
--   false_error         помечено администратором как ложная ошибка

CREATE TABLE IF NOT EXISTS public.attendance_marks (
  id                 BIGSERIAL PRIMARY KEY,

  -- идемпотентность: ключ от устройства
  client_uuid        UUID NOT NULL,

  employee_id        INTEGER REFERENCES public.employees(id),
  work_id            INTEGER NOT NULL REFERENCES public.works(id),
  assignment_id      INTEGER REFERENCES public.employee_assignments(id),
  device_id          INTEGER,

  source             VARCHAR(16) NOT NULL DEFAULT 'tablet',
  kind               VARCHAR(24) NOT NULL DEFAULT 'checkin',

  captured_at        TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  device_clock_skew_s INTEGER,

  -- геозона (ADR-8: единые имена)
  geo_lat            NUMERIC(10,7),
  geo_lng            NUMERIC(10,7),
  geo_accuracy       NUMERIC(8,2),
  geo_distance_m     NUMERIC(10,2),
  geo_verdict        VARCHAR(20),
  mock_location_flag BOOLEAN NOT NULL DEFAULT FALSE,

  -- лицо
  face_verdict       VARCHAR(20),
  face_score         NUMERIC(6,4),
  face_margin        NUMERIC(6,4),
  liveness_score     NUMERIC(6,4),
  model_id           VARCHAR(64),
  image_sha          VARCHAR(64),

  -- алкотест
  alco_required      BOOLEAN NOT NULL DEFAULT FALSE,
  alco_result        VARCHAR(16),
  alco_seed_id       BIGINT,
  alco_counter       BIGINT,
  alco_ticket_id     UUID,
  alco_face_verified BOOLEAN,

  -- связи
  linked_mark_id     BIGINT REFERENCES public.attendance_marks(id),
  field_checkin_id   INTEGER REFERENCES public.field_checkins(id),

  -- решение
  status             VARCHAR(24) NOT NULL DEFAULT 'needs_review',
  error_code         VARCHAR(48),
  comment            TEXT,
  early_leave_reason VARCHAR(64),
  early_leave_text   TEXT,

  -- исходное тело запроса: нужно, чтобы разобрать спор без догадок
  raw_json           JSONB NOT NULL DEFAULT '{}'::jsonb,

  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT attendance_marks_uuid_key UNIQUE (client_uuid),
  CONSTRAINT attendance_marks_source_chk CHECK (source IN ('tablet', 'phone')),
  CONSTRAINT attendance_marks_kind_chk CHECK (
    kind IN ('checkin', 'checkout', 'alco', 'early_leave', 'close', 'recheck')
  ),
  CONSTRAINT attendance_marks_status_chk CHECK (status IN (
    'local_pending', 'accepted', 'needs_review', 'error_not_in_crew',
    'error_face', 'rejected', 'duplicate', 'alco_required',
    'alco_positive', 'false_error'
  )),
  CONSTRAINT attendance_marks_geo_verdict_chk CHECK (
    geo_verdict IS NULL OR geo_verdict IN (
      'inside', 'outside', 'no_coords', 'low_accuracy', 'mock', 'no_geofence'
    )
  ),
  CONSTRAINT attendance_marks_alco_result_chk CHECK (
    alco_result IS NULL OR alco_result IN ('sober', 'drunk', 'skipped')
  )
);

-- Основные выборки: очередь по объекту за период и история сотрудника.
CREATE INDEX IF NOT EXISTS idx_attendance_marks_work_time
  ON public.attendance_marks (work_id, captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_marks_employee_time
  ON public.attendance_marks (employee_id, captured_at DESC);

-- Очереди разбора: РП смотрит needs_review, админ — ошибки.
CREATE INDEX IF NOT EXISTS idx_attendance_marks_status_time
  ON public.attendance_marks (status, captured_at DESC)
  WHERE status NOT IN ('accepted', 'duplicate');

-- Поиск дубля за день. Индекс по (employee_id, work_id), а «за день» режется
-- диапазоном captured_at в запросе: `captured_at >= день AND captured_at < день+1`.
-- Приведение captured_at::date в индексе запрещено — зависит от TimeZone,
-- поэтому не IMMUTABLE (Postgres: «functions in index expression must be marked IMMUTABLE»).
CREATE INDEX IF NOT EXISTS idx_attendance_marks_day
  ON public.attendance_marks (employee_id, work_id, captured_at)
  WHERE status IN ('accepted', 'needs_review', 'alco_required', 'alco_positive', 'duplicate');

-- Требуемые алкотесты, по которым нет результата — очередь администратора.
CREATE INDEX IF NOT EXISTS idx_attendance_marks_alco_gap
  ON public.attendance_marks (work_id, captured_at DESC)
  WHERE alco_required = TRUE AND alco_result IS NULL;

COMMENT ON TABLE public.attendance_marks IS
  'Attendance 3.0: сырой журнал доказательств. В табель попадает только accepted/подтверждённое РП. V521';
COMMENT ON COLUMN public.attendance_marks.client_uuid IS
  'UUIDv4 от устройства. Уникален: повторная отправка не создаёт дубль, а возвращает прежний вердикт.';
COMMENT ON COLUMN public.attendance_marks.geo_verdict IS
  'inside | outside | no_coords | low_accuracy | mock | no_geofence. Считается только на сервере.';
COMMENT ON COLUMN public.attendance_marks.status IS
  'accepted | needs_review | error_not_in_crew | error_face | rejected | duplicate | alco_required | alco_positive | false_error';
COMMENT ON COLUMN public.attendance_marks.raw_json IS
  'Исходное тело запроса устройства. Нужно для разбора спора без реконструкции по догадкам.';
