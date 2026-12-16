#!/bin/bash
echo "=== 1. /m/assets/assets в access.log.1 (ротация) ==="
grep -c "assets/assets" /var/log/nginx/access.log.1 2>/dev/null
grep "assets/assets" /var/log/nginx/access.log.1 2>/dev/null | head -3 | cut -c1-180
echo
echo "=== 2. какие IP просили двойной путь (error.log) ==="
grep -h "public/m/assets/assets/" /var/log/nginx/error.log | grep -o "client: [0-9.]*" | sort | uniq -c
echo
echo "=== 3. 45.115.26.203: запросы /m/assets/ обычные ==="
grep "45.115.26.203" /var/log/nginx/access.log | grep "/m/assets/" | head -5 | cut -c1-160
echo
echo "=== 4. field-api 401/403: user? ==="
grep -n "api/field" /tmp/asgard_72h.log | grep -E "401|403" | head -6
echo
echo "=== 5. quiz 400: тела ответов в логе нет, но проверим прогресс в БД ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select employee_id, lesson_id, attempts, passed, read_completed_at is not null as read from academy_worker_progress where employee_id=10030 order by lesson_id limit 20;"
echo
echo "=== 6. MAX_ATTEMPTS ==="
grep -n "MAX_ATTEMPTS" /var/www/asgard-crm/src/routes/field-academy.js | head -3
