\pset pager off
\echo '=== migrations table columns ==='
select column_name, data_type from information_schema.columns where table_name='migrations' order by ordinal_position;
\echo '=== last migrations ==='
select * from migrations order by 1 desc limit 8;
\echo '=== work_norm_globals present? ==='
select count(*) as n from settings where key = 'work_norm_globals';
\echo '=== settings keys sample work ==='
select key, length(value_json::text) from settings where key ilike '%norm%';
