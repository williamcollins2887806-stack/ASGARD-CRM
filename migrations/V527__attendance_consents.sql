-- V527: согласие на обработку биометрических данных (152-ФЗ)
--
-- ADR-6: баннер + галочка в приложении рабочего, без SMS-кода.
-- Это слабее АЭП из раздела 24 архитектуры, поэтому доказательство должно быть
-- максимально полным: что именно человек видел, когда, с какого устройства.
--
-- Храним:
--   doc_version   — версия документа («v1»); при новой версии требуется переподписание
--   doc_snapshot  — полный текст, который был показан. Без него через год нельзя
--                   доказать, на что человек соглашался
--   doc_hash      — sha256 текста, быстрая сверка «тот ли это документ»
--   accepted_at   — время нажатия
--   ip, device_info — в рамках правовой политики
--   revoked_at / revoke_reason — отзыв: шаблон деактивируется, факт в аудит
--
-- Одно согласие на версию: UNIQUE (employee_id, doc_version). Повторное
-- подписание той же версии не создаёт вторую строку.

CREATE TABLE IF NOT EXISTS public.attendance_consents (
  id            BIGSERIAL PRIMARY KEY,

  employee_id   INTEGER NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,

  doc_version   VARCHAR(16) NOT NULL,
  doc_snapshot  TEXT NOT NULL,
  doc_hash      VARCHAR(64) NOT NULL,

  accepted_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip            VARCHAR(64),
  device_info   TEXT,

  revoked_at      TIMESTAMPTZ,
  revoke_reason   TEXT,
  revoked_by      INTEGER REFERENCES public.users(id),

  CONSTRAINT attendance_consents_unique_version UNIQUE (employee_id, doc_version)
);

CREATE INDEX IF NOT EXISTS idx_attendance_consents_active
  ON public.attendance_consents (employee_id)
  WHERE revoked_at IS NULL;

COMMENT ON TABLE public.attendance_consents IS
  'Attendance 3.0: согласие на биометрию (152-ФЗ). Без действующего согласия шаблон лица не создаётся. V527';
COMMENT ON COLUMN public.attendance_consents.doc_snapshot IS
  'Полный текст, показанный сотруднику. Нужен, чтобы доказать предмет согласия спустя время.';
COMMENT ON COLUMN public.attendance_consents.doc_hash IS
  'sha256 от doc_snapshot. Быстрая сверка, что показанный текст — именно эта версия.';

-- ─────────────────────────────────────────────────────────────────────────────
-- Справочник версий документов: чтобы «v1» был не магической строкой в коде,
-- а записью с текстом и хешем. При выпуске v2 старые согласия остаются
-- действительными до переподписания, а новые подписываются на v2.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.attendance_consent_docs (
  version     VARCHAR(16) PRIMARY KEY,
  title       VARCHAR(255) NOT NULL,
  body        TEXT NOT NULL,
  doc_hash    VARCHAR(64) NOT NULL,
  is_current  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Текущая версия ровно одна. Частичный уникальный индекс на константу.
CREATE UNIQUE INDEX IF NOT EXISTS ux_attendance_consent_docs_current
  ON public.attendance_consent_docs ((is_current))
  WHERE is_current = TRUE;

COMMENT ON TABLE public.attendance_consent_docs IS
  'Attendance 3.0: версии текста согласия. Текущая версия ровно одна (is_current). V527';
