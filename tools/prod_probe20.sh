#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. prod thing.js: ON CONFLICT (D-183) есть? ==="
grep -n "ON CONFLICT (room_id, identity)" $P/src/routes/thing.js | head -3
md5sum $P/src/routes/thing.js
echo
echo "=== 2. /api/thing/rooms/:slug/token — почему 410 ==="
grep -n "code(410)" -B 12 $P/src/routes/thing.js | head -60
echo
echo "=== 3. 410 ответы: контекст в логе ==="
grep -n "statusCode\":410" -B 3 /tmp/asgard_72h.log | head -20
echo
echo "=== 4. /m/ 404 чанков: сколько всего и по каким датам (error.log) ==="
grep -h "public/m/assets/assets/" /var/log/nginx/error.log | awk '{print $1, $2}' | sort | uniq -c | head
grep -h "public/m/assets/assets/" /var/log/nginx/error.log | wc -l
echo
echo "=== 5. Кто запрашивал двойной путь: UA/client ==="
grep -h "public/m/assets/assets/" /var/log/nginx/error.log | grep -o "client: [0-9.]*" | sort | uniq -c | sort -rn | head -5
echo
echo "=== 6. 404 двойного пути в access.log: точный запрос и реферер ==="
grep "assets/assets/" /var/log/nginx/access.log | head -5
echo "--- всего ---"
grep -c "assets/assets/" /var/log/nginx/access.log
