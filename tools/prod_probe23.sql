\pset pager off
\echo '=== progress по урокам 153,159,160 для 10030 ==='
select employee_id, lesson_id, attempts, passed, read_completed_at, blocked_until
from academy_worker_progress
where employee_id = 10030 and lesson_id in (153,159,160,161);
\echo '=== есть ли такие уроки вообще ==='
select id, title, is_active from academy_lessons where id in (153,159,160,161);
\echo '=== всего вопросов у этих уроков ==='
select lesson_id, count(*) from academy_quiz_questions where lesson_id in (153,159,160,161) group by 1;
