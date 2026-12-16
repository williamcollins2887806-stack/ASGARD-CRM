#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. 45.115.26.203: полная последовательность (первые 25) ==="
grep "45.115.26.203" /var/log/nginx/access.log | head -25 | cut -c1-170
echo
echo "=== 2. /m/ ответ этому клиенту: реферер и размер ==="
grep "45.115.26.203" /var/log/nginx/access.log | grep ' /m/' | head -3
echo
echo "=== 3. ting_page прод 3465..3500 ==="
sed -n '3465,3500p' $P/public/assets/js/ting_page.js
echo
echo "=== 4. index.html: порядок ui.js и tenderguru_settings.js ==="
grep -n "ui.js\|tenderguru_settings.js\|asgard_smeta.js\|db.js" $P/public/index.html | head -20
echo
echo "=== 5. warehouse-v2-equipment: modal() строки 95..110 ==="
sed -n '95,112p' $P/public/assets/js/warehouse-v2-equipment.js
echo
echo "=== 6. .last-verified vs HEAD ==="
cat $P/tests/reports/.last-verified 2>/dev/null
echo
echo "=== 7. mobile bundle: index.html mtime vs desktop shell version ==="
grep -o "SHELL_VERSION = '[^']*'" $P/public/sw.js | head -1
echo
echo "=== 8. сколько /m/ 404 за сегодня по путям (access) ==="
awk '$9==404 && $7 ~ /^\/m\// {print $7}' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head -10
