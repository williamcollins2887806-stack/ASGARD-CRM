#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. nginx: все 404 по /m/assets/ (список) ==="
grep " 404 " /var/log/nginx/access.log /var/log/nginx/access.log.1 2>/dev/null | grep "/m/" | sed -E 's/.*"(GET|POST) ([^ ]+).*/\2/' | sort | uniq -c | sort -rn | head -25
echo
echo "=== 2. что реально лежит в public/m/assets (первые 10) ==="
ls $P/public/m/assets/*.js | head -10
echo "=== 3. существует ли DirectorsInbox-CEAD2F0U.js где-то ==="
find $P/public -name "DirectorsInbox-*.js" 2>/dev/null | head -10
echo "=== 4. vite base в mobile-app ==="
cat $P/public/mobile-app/vite.config.js 2>/dev/null | head -60
echo "=== 5. index.html /m: базовый путь ==="
grep -o 'src="[^"]*"' $P/public/m/index.html | head -5
grep -o 'href="[^"]*"' $P/public/m/index.html | head -5
echo "=== 6. nginx конфиг: alias root для /m ==="
grep -n "location /m" -A 12 /etc/nginx/sites-enabled/* 2>/dev/null | head -40
echo "=== 7. 404 в nginx: даты по /m ==="
grep " 404 " /var/log/nginx/access.log 2>/dev/null | grep "/m/" | awk '{print $4}' | cut -c2-12 | sort | uniq -c | head
