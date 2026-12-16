-- V536 down: откат сканов документов сотрудника + фото из карточки
-- ──────────────────────────────────────────────────────────────────────────────
-- ВНИМАНИЕ: DROP COLUMN employee_id удаляет привязку сканов к людям. Сами файлы
-- на диске в uploads/private/employees/ остаются — их надо снести отдельно,
-- если откат окончательный. Строки documents при этом сохраняются (они могут
-- содержать и тендерные документы).

DROP INDEX IF EXISTS idx_documents_pending;
DROP INDEX IF EXISTS idx_documents_employee;

ALTER TABLE employees
  DROP COLUMN IF EXISTS photo_url;

ALTER TABLE documents
  DROP COLUMN IF EXISTS pending_since,
  DROP COLUMN IF EXISTS ai_extracted,
  DROP COLUMN IF EXISTS storage_path,
  DROP COLUMN IF EXISTS doc_kind,
  DROP COLUMN IF EXISTS employee_id;
