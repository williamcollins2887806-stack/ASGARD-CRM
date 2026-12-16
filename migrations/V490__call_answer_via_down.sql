-- Откат V490
DROP INDEX IF EXISTS idx_call_history_answer_via;
ALTER TABLE call_history DROP COLUMN IF EXISTS answer_via;
