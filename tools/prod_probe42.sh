#!/bin/bash
cd /var/www/asgard-crm
echo "=== 1. сервис: экспорт ==="
node -e "const s=require('/var/www/asgard-crm/src/services/tender-outcome-enrich'); console.log('resolveOutcomeMatchQueue:', typeof s.resolveOutcomeMatchQueue);"
echo
echo "=== 2. роуты: модуль грузится (старая версия на проде) ==="
node -e "const r=require('/var/www/asgard-crm/src/routes/tenders-registry'); console.log('tenders-registry:', typeof r);"
echo
echo "=== 3. таблица очереди: колонки ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select column_name, data_type from information_schema.columns where table_name='tender_outcome_match_queue' order by ordinal_position;"
echo
echo "=== 4. ALLOWED_ROLES в tenders-registry ==="
grep -n "const ALLOWED_ROLES" /var/www/asgard-crm/src/routes/tenders-registry.js
