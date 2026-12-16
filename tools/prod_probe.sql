\pset pager off
\echo '=== settings work_norm ==='
select key, left(value_json::text, 300) as val from settings where key like 'work_norm%';
\echo '=== settings keys with log_monitor ==='
select key, left(value_json::text, 120) from settings where key like 'log_monitor%';
\echo '=== migrations >= V480 ==='
select version, applied_at from migrations where version >= 'V480' order by version;
\echo '=== users ==='
select id, name, role, is_active from users where id in (1,3465,3472,3474);
\echo '=== telephony_calls columns ==='
select column_name, data_type from information_schema.columns where table_name = 'telephony_calls' order by ordinal_position;
