#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. registry_tab на проде: зовёт outcome queue? ==="
grep -n "loadOutcomeMatchQueue\|outcomeQueueItems" $P/public/assets/js/registry_tab.js | head -5
ls -la --time-style=+%F_%T $P/public/assets/js/registry_tab.js $P/public/assets/js/registry_api.js
echo
echo "=== 2. estimates 403: кто запрашивал (ip/user) ==="
grep -n "api/data/estimates" /tmp/asgard_72h.log | head -3
echo "--- роль ROLE_PERMISSIONS: PM read estimates? ---"
sed -n '370,400p' $P/src/routes/data.js
echo
echo "=== 3. office-attendance 403: staff 247/256 user_id ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select id, fio, user_id from staff where id in (247,256);"
echo
echo "=== 4. какая роль у user, кто читал attendance ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select id, name, role from users where id in (3472,3474,3465);"
echo
echo "=== 5. canReadAllHours ==="
grep -n "function canReadAllHours" -A 10 $P/src/routes/office-attendance.js
echo
echo "=== 6. .catch(() => ({rows:[]})) в director-analytics — 2 места без параметров ==="
sed -n '576,592p' $P/src/routes/director-analytics.js
