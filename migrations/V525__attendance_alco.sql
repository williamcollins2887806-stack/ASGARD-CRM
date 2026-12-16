-- V525: алкотест — подписанные seeds и QR-тикеты
--
-- Прибор ручной, к планшету не подключён (раздел 10 архитектуры): мастер
-- физически измеряет и нажимает «Трезв» / «Нетрезв». Система решает, КОГО
-- тестировать, и фиксирует, кто из мастеров что нажал.
--
-- Жеребьёвка должна работать без интернета, поэтому она детерминированная (ADR-5):
--   h = HMAC-SHA256(seed, date || work_id || counter)
--   тест обязателен при int(h[0..3]) % every_n == 0
--
-- seed один на объект и сутки и ОБЩИЙ для планшета и телефона. Иначе телефон
-- отправит человека к мастеру, а планшет решит, что тест не нужен — и мастер
-- увидит противоречивые требования.
--
-- seed_enc: шифротекст (AES-GCM, ключ в окружении сервера). В открытом виде
-- seed не храним: он позволяет предсказать очередь, а мастер не должен её знать.
-- signature: HMAC от (work_id|date|every_n|base_counter), чтобы устройство
-- могло проверить, что seed выдан сервером, а не подделан на планшете.

CREATE TABLE IF NOT EXISTS public.alco_seeds (
  id            BIGSERIAL PRIMARY KEY,

  work_id       INTEGER NOT NULL REFERENCES public.works(id),
  date          DATE NOT NULL,

  seed_enc      BYTEA NOT NULL,
  signature     VARCHAR(64) NOT NULL,
  base_counter  BIGINT NOT NULL DEFAULT 0,
  every_n       SMALLINT NOT NULL DEFAULT 10,
  max_counter   INTEGER,

  issued_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,

  CONSTRAINT alco_seeds_work_date_key UNIQUE (work_id, date),
  CONSTRAINT alco_seeds_every_n_chk CHECK (every_n BETWEEN 2 AND 100)
);

CREATE INDEX IF NOT EXISTS idx_alco_seeds_active
  ON public.alco_seeds (work_id, date)
  WHERE revoked_at IS NULL;

COMMENT ON TABLE public.alco_seeds IS
  'Attendance 3.0: подписанный seed жеребьёвки алкотеста, один на объект и сутки. Общий для планшета и телефона (ADR-5). V525';
COMMENT ON COLUMN public.alco_seeds.seed_enc IS
  'AES-GCM шифротекст seed. В открытом виде не храним: по seed можно предсказать очередь тестов.';
COMMENT ON COLUMN public.alco_seeds.max_counter IS
  'Сколько отметок покрывает seed. NULL — без ограничения до expires_at. При исчерпании включается fallback первых K.';

-- ─────────────────────────────────────────────────────────────────────────────
-- QR-тикет: телефон не закрывает отметку, если выпал тест — он выдаёт тикет,
-- а планшет его принимает. Один тикет на одну отметку одного сотрудника.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.alco_tickets (
  id            BIGSERIAL PRIMARY KEY,

  ticket_id     UUID NOT NULL,

  work_id       INTEGER NOT NULL REFERENCES public.works(id),
  employee_id   INTEGER NOT NULL REFERENCES public.employees(id),
  mark_id       BIGINT REFERENCES public.attendance_marks(id) ON DELETE SET NULL,
  device_id     BIGINT REFERENCES public.attendance_devices(id) ON DELETE SET NULL,

  status        VARCHAR(16) NOT NULL DEFAULT 'issued',
  signature     VARCHAR(64) NOT NULL,

  issued_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,

  CONSTRAINT alco_tickets_ticket_key UNIQUE (ticket_id),
  CONSTRAINT alco_tickets_status_chk CHECK (
    status IN ('issued', 'in_progress', 'used', 'reissued', 'expired', 'void')
  )
);

-- Один активный тикет на сотрудника: два тикета одновременно — это либо
-- повторное нажатие, либо попытка обойти проверку на другом планшете.
CREATE UNIQUE INDEX IF NOT EXISTS ux_alco_tickets_active_per_employee
  ON public.alco_tickets (employee_id, work_id)
  WHERE status IN ('issued', 'in_progress');

CREATE INDEX IF NOT EXISTS idx_alco_tickets_status
  ON public.alco_tickets (work_id, status, issued_at DESC);

COMMENT ON TABLE public.alco_tickets IS
  'Attendance 3.0: одноразовый QR-тикет. Связывает телефонную отметку и планшет. V525';
COMMENT ON COLUMN public.alco_tickets.status IS
  'issued → in_progress (планшет забрал) → used. reissued — перевыдан админом только исходному сотруднику.';
