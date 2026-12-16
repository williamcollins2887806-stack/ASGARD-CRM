-- V505 (откат): убираем категорию `service`.
--
-- ВНИМАНИЕ: если на неё уже ссылаются позиции ведомостей, они останутся с
-- `category_code = 'service'` и снова попадут под блокировку canFinishTech.
-- Перед откатом проверьте:
--   SELECT count(*) FROM tkp_quick_sessions
--    WHERE stage_state::text LIKE '%"category_code": "service"%';

BEGIN;

DELETE FROM work_norm_categories WHERE code = 'service';

COMMIT;
