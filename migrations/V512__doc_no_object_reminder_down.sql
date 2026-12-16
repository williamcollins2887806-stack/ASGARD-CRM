-- Откат V512.
DROP INDEX IF EXISTS idx_doc_no_object_reminder_created;
DROP TABLE IF EXISTS doc_no_object_reminder;
DELETE FROM migrations WHERE version = 'V512';
