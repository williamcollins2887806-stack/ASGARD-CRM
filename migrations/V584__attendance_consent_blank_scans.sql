-- V584: загруженный бланк согласия на биометрию.
-- Файл лежит в private-files/consent-scans, вне статической раздачи /uploads/.

CREATE TABLE IF NOT EXISTS public.attendance_consent_scans (
  id            BIGSERIAL PRIMARY KEY,
  employee_id   INTEGER NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  stored_path   TEXT NOT NULL,
  mime          VARCHAR(80) NOT NULL,
  size_bytes    INTEGER NOT NULL,
  sha256        VARCHAR(64) NOT NULL,
  uploaded_by   INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attendance_consent_scans_emp
  ON public.attendance_consent_scans (employee_id, uploaded_at DESC);

COMMENT ON TABLE public.attendance_consent_scans IS
  'Скан заполненного бланка согласия на биометрию. Файл только через ACL-роут.';
