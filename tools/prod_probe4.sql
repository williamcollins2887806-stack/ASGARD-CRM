\pset pager off
\echo '=== work_norm_globals: ключи из V487 ==='
select key, value_num from work_norm_globals where key in ('crew_span','master_span','observer_ratio','shift_lunch_min','shift_breaks_min','shift_pzr_min','shift_handover_min','permit_daily_min') order by key;
\echo '=== всего строк в work_norm_globals ==='
select count(*) from work_norm_globals;
\echo '=== calls / thing rooms ==='
select count(*) from thing_rooms;
\echo '=== telephony: какие таблицы есть ==='
select table_name from information_schema.tables where table_name like '%call%' order by 1;
\echo '=== call_history created_at последние ==='
select count(*), max(created_at) from call_history;
