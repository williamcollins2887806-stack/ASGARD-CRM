#!/bin/bash
# Диагностика состояния прода (только чтение)
echo "=== restart counter (72h) ==="
journalctl -u asgard-crm --since "72 hours ago" --no-pager | grep -c "Scheduled restart job"
echo "=== last 10 restart events ==="
journalctl -u asgard-crm --no-pager | grep -E "Scheduled restart job|Failed with result" | tail -10
echo "=== active since ==="
systemctl show asgard-crm -p ActiveEnterTimestamp -p NRestarts
echo "=== shell version prod ==="
grep -o 'ASGARD_SHELL_VERSION[^,;]*' /var/www/asgard-crm/public/index.html | head -2
grep -o 'SHELL_VERSION[^;,]*' /var/www/asgard-crm/public/sw.js | head -2
echo "=== prod git HEAD ==="
cd /var/www/asgard-crm && git rev-parse HEAD 2>/dev/null; git log --oneline -1 2>/dev/null
echo "=== модули, которых жаловался лог ==="
ls -la /var/www/asgard-crm/src/services/invoice-items-check.js
echo "=== settings work_norm_globals (V487) ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select key, left(value_json::text, 300) from settings where key like 'work_norm%';" 2>&1 | head -20
echo "=== migrations journal: V487/V48x ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select version, applied_at from migrations where version >= 'V480' order by version;" 2>&1 | head -30
echo "=== telephony t. alias query check (created_by) ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select column_name from information_schema.columns where table_name='telephony_calls' and column_name in ('created_by','user_id','owner_id');" 2>&1
echo "=== user 3465/3472/3474 ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select id, name, role, is_active from users where id in (1,3465,3472,3474);" 2>&1
echo "=== schema: telephony_calls columns ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "\d telephony_calls" 2>&1 | head -30
