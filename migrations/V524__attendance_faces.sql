-- V524: биометрические шаблоны и версии состава бригады
--
-- В CRM фото сотрудника — это employees.active_avatar (поле-строка, отдаётся
-- через GET /employees/:id/photo). Биометрических шаблонов не было вообще.
-- Создаём отдельную таблицу: фото для карточки и шаблон для распознавания —
-- разные сущности с разным сроком жизни и разными правилами.
--
-- ADR-2: model_id обязателен. Смешивать эмбеддинги разных моделей нельзя.
--   w600k_r50 — серверная (точность)
--   w600k_mbf — планшетная int8 (скорость)
--
-- ADR-3/152-ФЗ: шаблон создаётся ТОЛЬКО при наличии действующего согласия
-- (attendance_consents, V527). Без согласия — строка не появляется.
--
-- При смене фото: новый шаблон, старый получает revoked_at и выходит из матча.
-- UNIQUE (employee_id, model_id, photo_sha) не даёт накопить дубли одного кадра.

CREATE TABLE IF NOT EXISTS public.attendance_faces (
  id           BIGSERIAL PRIMARY KEY,

  employee_id  INTEGER NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  model_id     VARCHAR(64) NOT NULL,
  dim          SMALLINT NOT NULL DEFAULT 512,

  -- Вектор в float32. BYTEA, а не float[]: читаем/пишем как бинарь,
  -- не зависим от расширений и не теряем точность на преобразованиях.
  vector       BYTEA NOT NULL,

  photo_sha    VARCHAR(64) NOT NULL,
  source_photo TEXT,
  quality_json JSONB NOT NULL DEFAULT '{}'::jsonb,

  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at   TIMESTAMPTZ,
  revoke_reason VARCHAR(64),

  CONSTRAINT attendance_faces_unique_photo UNIQUE (employee_id, model_id, photo_sha),
  CONSTRAINT attendance_faces_dim_chk CHECK (dim = 512)
);

-- Матч всегда идёт по (model_id) + активные шаблоны: индекс ровно под это.
CREATE INDEX IF NOT EXISTS idx_attendance_faces_active
  ON public.attendance_faces (model_id, employee_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_attendance_faces_employee
  ON public.attendance_faces (employee_id);

COMMENT ON TABLE public.attendance_faces IS
  'Attendance 3.0: биометрические шаблоны. Один сотрудник может иметь шаблоны разных model_id. V524';
COMMENT ON COLUMN public.attendance_faces.vector IS
  'float32 x dim, L2-нормализованный. Сравнение только внутри одного model_id (ADR-2).';
COMMENT ON COLUMN public.attendance_faces.revoked_at IS
  'Шаблон выведен из матча (сменилось фото/модель/отозвано согласие). Строку не удаляем — нужен след.';
COMMENT ON COLUMN public.attendance_faces.quality_json IS
  'Метрики качества кадра из ядра: размер лица, резкость, яркость, поза. Для статуса low_quality в админке.';

-- ─────────────────────────────────────────────────────────────────────────────
-- Версия состава бригады: планшет тянет только дельту.
--
-- Без этого при 40 людях каждая синхронизация тянет мегабайты фото и векторов.
-- Устройство присылает известную version, сервер отвечает 304, если она актуальна.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.attendance_brigade_versions (
  work_id    INTEGER PRIMARY KEY REFERENCES public.works(id) ON DELETE CASCADE,
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.attendance_brigade_versions IS
  'Attendance 3.0: версия состава бригады объекта. Планшет запрашивает /brigade?version=N и получает 304 при совпадении. V524';

-- Триггер: любое изменение состава поднимает версию, чтобы планшет узнал о нём.
-- Трогаем только employee_assignments (состав бригады), не сами отметки.
CREATE OR REPLACE FUNCTION public.attendance_bump_brigade_version()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_work_id INTEGER;
BEGIN
  v_work_id := COALESCE(NEW.work_id, OLD.work_id);
  IF v_work_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  INSERT INTO public.attendance_brigade_versions (work_id, version, updated_at)
       VALUES (v_work_id, 2, NOW())
  ON CONFLICT (work_id) DO UPDATE
          SET version = public.attendance_brigade_versions.version + 1,
              updated_at = NOW();

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_attendance_bump_brigade ON public.employee_assignments;
CREATE TRIGGER trg_attendance_bump_brigade
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_assignments
  FOR EACH ROW
  EXECUTE FUNCTION public.attendance_bump_brigade_version();

COMMENT ON FUNCTION public.attendance_bump_brigade_version() IS
  'Attendance 3.0: поднимает attendance_brigade_versions при изменении состава бригады. V524';
