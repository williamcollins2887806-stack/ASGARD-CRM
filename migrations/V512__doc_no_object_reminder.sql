-- V512: отметка «инициатору напомнили, что у счёта нет объекта».
--
-- Зачем отдельная таблица, а не колонка в doc_registry:
--   окно отправки в кроне — сутки (защита от пропущенного прогона), поэтому
--   между прогонами оно пересекается. Без отметки один и тот же счёт
--   получил бы два письма за сутки. Флаг в doc_registry пришлось бы
--   сбрасывать при смене объекта — лишняя логика в горячем пути.
--
-- ON CONFLICT (doc_id) в кроне требует PRIMARY KEY на doc_id.

CREATE TABLE IF NOT EXISTS doc_no_object_reminder (
  doc_id      INTEGER PRIMARY KEY,
  sent_to     TEXT,
  sent_cc     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE doc_no_object_reminder IS
  'Напоминания инициатору: у счёта реестра не указан объект. Одна строка на счёт — антидубль.';

COMMENT ON COLUMN doc_no_object_reminder.sent_to IS 'Кому ушло в To (инициатор, иначе офис-менеджер)';
COMMENT ON COLUMN doc_no_object_reminder.sent_cc IS 'Копия (офис-менеджер)';

-- Индекс по дате: для разбора «сколько писем ушло за период» без скана.
CREATE INDEX IF NOT EXISTS idx_doc_no_object_reminder_created
  ON doc_no_object_reminder(created_at DESC);

-- Запись в журнал public.migrations делает мигратор (npm run migrate),
-- в SQL-файле её быть не должно.
