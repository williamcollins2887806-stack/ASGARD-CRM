#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. V486/V487/V488/V492: файлы на проде ==="
for v in 486 487 488 492; do
  n=$(ls $P/migrations/ 2>/dev/null | grep -c "^V${v}__")
  echo "  V$v: файлов $n"
done
echo
echo "=== 2. объекты схемы, которые эти миграции создают ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select 'thing_client_metrics' t, to_regclass('public.thing_client_metrics')::text from (select 1) x union all select 'work_norm_globals', to_regclass('public.work_norm_globals')::text union all select 'tender_outcome_match_queue', to_regclass('public.tender_outcome_match_queue')::text;"
echo
echo "=== 3. V487 файл есть локально у нас ==="
cd /Users 2>/dev/null || true
echo "  (проверяется отдельно на Windows)"
echo
echo "=== 4. сколько всего файлов миграций и сколько записей в журнале ==="
ls $P/migrations/*.sql 2>/dev/null | grep -v "_down" | wc -l
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -t -c "select count(*) from migrations;"
echo
echo "=== 5. последние 5 файлов миграций по имени на проде ==="
ls $P/migrations/ | grep -v "_down" | sort -V | tail -5
