\pset pager off
\pset format unaligned
\pset tuples_only on
select fio, position, is_active, naks, naks_number, naks_expiry, permits, qualification_name, qualification_grade, is_officially_employed, department from employees where is_active=true and (position ilike '%свар%' or position ilike '%дефект%' or position ilike '%диагност%' or position ilike '%эксперт%' or position ilike '%инженер%' or position ilike '%мастер%' or position ilike '%прораб%' or position ilike '%начальник%' or position ilike '%руковод%' or fio ilike '%Тапенов%' or fio ilike '%Климакин%' or fio ilike '%Андросов%' or naks_number is not null and naks_number<>'' or permits is not null) order by fio;
