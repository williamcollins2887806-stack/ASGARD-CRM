\pset pager off
\pset format unaligned
\pset tuples_only on
select fio, position, docs_url from employees where is_active=true and docs_url is not null and docs_url<>'' limit 20;
