-- V537: бумажное согласие на биометрию + автор отметки
-- ──────────────────────────────────────────────────────────────────────────────
-- Задача: сотрудник подписал согласие на бумаге — офис должен отметить это в
-- CRM, иначе шаблон лица не создастся (enrollFace проверяет activeConsent и
-- при отсутствии отвечает no_consent).
--
-- Почему отдельные колонки, а не «переиспользовать device_info»:
--   • source = paper/app — отличить бумагу от подписи в приложении. Без этого
--     через год нельзя ответить «как именно получено согласие», а это первый
--     вопрос при проверке обработки биометрии.
--   • marked_by — кто именно отметил. CRM фиксирует заявление офиса о подписи,
--     и должно быть видно, чьё это заявление. device_info для этого не годится:
--     там строка user-agent, а не учётная запись.
--
-- Отзыв бумажного согласия использует существующие revoked_at/revoke_reason/
-- revoked_by — новых колонок не требует.

ALTER TABLE public.attendance_consents
  ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'app',
  ADD COLUMN IF NOT EXISTS marked_by INTEGER REFERENCES public.users(id) ON DELETE SET NULL;

-- Значение по умолчанию оставляет старые строки в 'app' — это верно: до V537
-- согласия приходили только из приложения рабочего.
COMMENT ON COLUMN public.attendance_consents.source IS
  'Как получено согласие: app = подписано в приложении рабочего, paper = бумага, отмечено офисом. V537';
COMMENT ON COLUMN public.attendance_consents.marked_by IS
  'Кто отметил бумажное согласие (users.id). NULL для подписи в приложении. V537';

-- CHECK на допустимые значения. Пересоздаём, чтобы повторный прогон миграции
-- не падал на уже существующем ограничении.
ALTER TABLE public.attendance_consents
  DROP CONSTRAINT IF EXISTS attendance_consents_source_check;
ALTER TABLE public.attendance_consents
  ADD CONSTRAINT attendance_consents_source_check
  CHECK (source IN ('app', 'paper'));

-- Быстрый ответ на вопрос «у кого согласие с бумаги» — для отчётов и аудита.
CREATE INDEX IF NOT EXISTS idx_attendance_consents_paper
  ON public.attendance_consents (employee_id, accepted_at DESC)
  WHERE source = 'paper' AND revoked_at IS NULL;

-- Фиксируем миграцию в журнале (проект ведёт public.migrations;
-- колонка времени называется executed_at, а не applied_at).
INSERT INTO public.migrations (name, executed_at, applied_by, source)
SELECT 'V537__attendance_consent_paper', NOW(), 'asgard', 'targeted'
WHERE NOT EXISTS (SELECT 1 FROM public.migrations WHERE name = 'V537__attendance_consent_paper');
