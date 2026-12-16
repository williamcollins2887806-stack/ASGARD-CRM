#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. таблица очереди на проде ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select count(*) from tender_outcome_match_queue;" 2>&1
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select status, count(*) from tender_outcome_match_queue group by 1;" 2>&1
echo
echo "=== 2. колонка loss_source есть? ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select column_name from information_schema.columns where table_name='tenders' and column_name='loss_source';" 2>&1
echo
echo "=== 3. V466 в журнале миграций ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select id, name, executed_at from migrations where name like '%466%';" 2>&1
echo
echo "=== 4. index.html: версия и mtime ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" $P/public/index.html | head -1
ls -la --time-style=+%F_%T $P/public/index.html $P/public/sw.js
echo
echo "=== 5. где роуты очереди (поиск по всему src) ==="
grep -rn "tender_outcome_match_queue" $P/src/ | head -10
echo
echo "=== 6. старые версии index.html в памяти? перезагрузки ==="
grep -c "index.html reloaded" /tmp/asgard_72h.log
grep "index.html reloaded" /tmp/asgard_72h.log | tail -3 | cut -c1-15
