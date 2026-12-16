\pset pager off
\pset format unaligned
\pset tuples_only on
select fio, position, naks, naks_number, naks_expiry, permits::text, qualification_name, qualification_grade from employees where is_active=true and ((naks_number is not null and naks_number<>'') or (permits::text <> '[]' and permits is not null) or position ilike '%дефект%' or position ilike '%эксперт%' or position ilike '%диагност%' or fio ilike '%Тапенов%' or fio ilike '%Климакин%' or fio ilike '%Илюхин%' or fio ilike '%Андросов%') order by fio;
