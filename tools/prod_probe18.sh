#!/bin/bash
echo "=== 1. nginx error.log: даты у /m/assets/assets ==="
grep -h "assets/assets" /var/log/nginx/error.log /var/log/nginx/error.log.1 2>/dev/null | head -3
grep -h "assets/assets" /var/log/nginx/error.log /var/log/nginx/error.log.1 2>/dev/null | wc -l
echo
echo "=== 2. error.log: диапазон дат (первые/последние строки) ==="
head -1 /var/log/nginx/error.log; tail -1 /var/log/nginx/error.log
echo
echo "=== 3. сколько всего 404 по /m/ в access.log.1 ==="
grep -c " /m/" /var/log/nginx/access.log.1 2>/dev/null
grep " /m/" /var/log/nginx/access.log.1 2>/dev/null | awk '{print $9}' | sort | uniq -c | sort -rn | head
echo
echo "=== 4. какие пути /m 404 (access.log.1) ==="
grep " /m/" /var/log/nginx/access.log.1 2>/dev/null | grep " 404 " | sed -E 's/.*"(GET|POST) ([^ ]+).*/\2/' | sort | uniq -c | sort -rn | head -20
echo
echo "=== 5. сегодняшние 404 с 200-й строкой: /api ==="
grep " 404 " /var/log/nginx/access.log 2>/dev/null | sed -E 's/.*"(GET|POST) ([^ ]+).*/\2/' | sort | uniq -c | sort -rn | head -20
echo
echo "=== 6. есть ли старый index.html где-то с base ./ (кэш SW) ==="
ls -la /var/www/asgard-crm/public/m/index.html
grep -o 'assets/index-[A-Za-z0-9_-]*\.js' /var/www/asgard-crm/public/m/index.html | head -2
echo
echo "=== 7. sw.js: стратегия для навигации /m ==="
grep -n "navigate\|index.html\|caches.match" /var/www/asgard-crm/public/sw.js | head -20
