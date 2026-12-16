\pset pager off
\echo '=== 1. Запрос "Внимание заявок" с ПРАВИЛЬНЫМИ параметрами ($1,$2) ==='
SELECT count(*) AS n
FROM v_unified_kanban_cards c
LEFT JOIN pre_tender_requests pt
  ON c.entity_kind = 'pre_tender' AND pt.id = c.entity_id
LEFT JOIN inbox_applications ia
  ON c.entity_kind = 'inbox_application' AND ia.id = c.entity_id
WHERE c.flow_type = ANY('{application,pre_tender}'::text[])
  AND c.v3_column = ANY('{overdue,today,attention}'::text[])
  AND COALESCE(pt.work_deadline, ia.created_at::date) IS NOT NULL
  AND COALESCE(pt.work_deadline, ia.created_at::date) >= CURRENT_DATE - INTERVAL '30 days'
  AND COALESCE(pt.work_deadline, ia.created_at::date) <= CURRENT_DATE + INTERVAL '3 days';

\echo '=== 2. типы v3_column, чтобы проверить список ATTENTION_APP_COLS ==='
SELECT DISTINCT v3_column FROM v_unified_kanban_cards LIMIT 30;

\echo '=== 3. очередь матчей: структура и содержимое ==='
SELECT id, tender_id, status, jsonb_array_length(match_candidates::jsonb) AS cands
FROM tender_outcome_match_queue ORDER BY id DESC LIMIT 5;

\echo '=== 4. прогресс квизов, которые давали 400 ==='
SELECT employee_id, lesson_id, attempts, passed, score
FROM academy_worker_progress
WHERE employee_id = 10030 AND lesson_id IN (153,159,160) ORDER BY lesson_id;
