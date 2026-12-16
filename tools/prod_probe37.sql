\pset pager off
\echo '=== V480..V495 в журнале ==='
select id, name, executed_at from migrations where name ~ 'V4(8|9)[0-9]' order by id;
\echo '=== какие файлы миграций V480+ есть локально на проде ==='
