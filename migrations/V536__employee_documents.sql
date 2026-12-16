-- V536: сканы документов сотрудника + фото из карточки
-- ──────────────────────────────────────────────────────────────────────────────
-- Задача: HR / рук. ТО / ТО / офис-менеджер загружает паспорт, СНИЛС, ИНН в
-- модалку «+ Добавить», система распознаёт и заполняет анкету, человек
-- проверяет и правит. Сканы живут в карточке сотрудника и скачиваются оттуда.
--
-- Почему привязка к `employees`, а не к `documents.tender_id`/`work_id`:
-- таблица `documents` заводилась под документы тендеров и работ. Колонки
-- employee_id в ней не было — привязать скан к человеку было НЕЧЕМ, поэтому
-- в карточке и осталась только текстовая ссылка на внешнюю папку (docs_url).
--
-- storage_path, а не filename: `documents.filename`/`download_url` рассчитаны
-- на раздачу из публичного `uploads/` через @fastify/static. Документы с
-- паспортными данными кладём в `uploads/private/**` (этот каталог статика не
-- отдаёт вообще — см. onRequest-хук в src/index.js) и раздаём только через
-- ACL-роут с проверкой ролей.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS doc_kind TEXT,
  ADD COLUMN IF NOT EXISTS storage_path TEXT,
  ADD COLUMN IF NOT EXISTS ai_extracted JSONB,
  ADD COLUMN IF NOT EXISTS pending_since TIMESTAMPTZ;

-- Тип скана. NULL допустим: старые документы тендеров к сотрудникам не относятся,
-- а у новых запись без doc_kind = «не классифицировано».
COMMENT ON COLUMN documents.doc_kind IS
  'Тип скана сотрудника: passport | snils | inn | permit | other (NULL = не классифицирован).';
COMMENT ON COLUMN documents.storage_path IS
  'Приватный путь файла (private/employees/...). NULL для файлов из публичного uploads/.';
COMMENT ON COLUMN documents.ai_extracted IS
  'Результат распознавания документа: поля, предупреждения, модель, время (аудит: что система предложила и что человек поправил).';
COMMENT ON COLUMN documents.pending_since IS
  'Момент загрузки скана ДО привязки к сотруднику. Записи старше 24 ч без employee_id удаляются (брошенная модалка).';

-- Список сканов карточки: WHERE employee_id = $1 ORDER BY created_at DESC.
CREATE INDEX IF NOT EXISTS idx_documents_employee
  ON documents (employee_id, created_at DESC)
  WHERE employee_id IS NOT NULL;

-- Уборка брошенных загрузок: дешёвый частичный индекс по «висящим» строкам.
CREATE INDEX IF NOT EXISTS idx_documents_pending
  ON documents (pending_since)
  WHERE employee_id IS NULL AND pending_since IS NOT NULL;

-- Фото сотрудника из карточки.
--
-- ВАЖНО: НЕ используем employees.active_avatar. Это название косметического
-- аватара в игровом модуле («Аватар "Берсерк"»), а не фотография лица — см.
-- комментарий в src/services/attendance/photo.js. Настоящий снимок живёт в
-- worker_profiles.photo_url (его заполняет анкета); photo_url здесь — источник
-- для карточки и как fallback для биометрии.
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS photo_url TEXT;

COMMENT ON COLUMN employees.photo_url IS
  'Фото сотрудника из карточки (/uploads/... или data:image/...). Не путать с active_avatar — там косметика игры.';
