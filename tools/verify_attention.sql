\pset pager off
\echo '=== v3_column для application/pre_tender ==='
SELECT c.v3_column, count(*) FROM v_unified_kanban_cards c
WHERE c.flow_type = ANY('{application,pre_tender}'::text[])
GROUP BY 1 ORDER BY 2 DESC;

\echo '=== какие статусы ждёт код ATTENTION: new, calc, approval, kp_prep, addendum ==='
SELECT count(*) AS attention_count
FROM v_unified_kanban_cards c
WHERE c.flow_type = ANY('{application,pre_tender}'::text[])
  AND c.v3_column = ANY('{new,calc,approval,kp_prep,addendum}'::text[]);

\echo '=== APP_STATUSES из кода против реальных ==='
SELECT DISTINCT v3_column FROM v_unified_kanban_cards c
WHERE c.flow_type = ANY('{application,pre_tender}'::text[]) ORDER BY 1;
