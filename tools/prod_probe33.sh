#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. /i.php 9514 байт = index.html? ==="
ls -la $P/public/index.html | awk '{print "index.html size:", $5}'
curl -s -o /dev/null -w "/i.php -> %{http_code} size=%{size_download}\n" http://127.0.0.1:3000/i.php
curl -s -o /dev/null -w "/nonexistent-xyz -> %{http_code} size=%{size_download}\n" http://127.0.0.1:3000/nonexistent-xyz
curl -s -o /dev/null -w "/api/nonexistent -> %{http_code} size=%{size_download}\n" http://127.0.0.1:3000/api/nonexistent
echo
echo "=== 2. /v2/ трафик за 72ч (nginx) ==="
grep '"GET /v2/' /var/log/nginx/access.log.1 2>/dev/null | wc -l
grep '"GET /v2/' /var/log/nginx/access.log 2>/dev/null | wc -l
echo
echo "=== 3. /m/ трафик за 72ч ==="
grep -c 'GET /m/' /var/log/nginx/access.log.1 2>/dev/null
echo
echo "=== 4. mobile UA и POST client-errors ==="
grep 'POST /api/client-errors' /var/log/nginx/access.log.1 2>/dev/null | grep -o '"Mozilla[^"]*"' | cut -c1-70 | sort | uniq -c | sort -rn | head -5
echo
echo "=== 5. field 401: путь и время ==="
grep '"statusCode":401' /tmp/asgard_72h.log | grep -o '"url":"/api/field[^"]*"' | sort | uniq -c
echo
echo "=== 6. быстрый smoke: есть ли роут outcome-match на проде в коде ==="
grep -rn "outcome-match" $P/src/ | wc -l
curl -s -o /dev/null -w "GET /api/tenders/registry/outcome-match-queue -> %{http_code}\n" "http://127.0.0.1:3000/api/tenders/registry/outcome-match-queue"
echo
echo "=== 7. db.js sizing: e.code failure proof ==="
node -e "const e = new Error('office_not_confirmed'); console.log('code у такого Error:', e.code);"
