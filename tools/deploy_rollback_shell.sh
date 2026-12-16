#!/bin/bash
# СРОЧНЫЙ откат оболочки. Причина: при scp двух index.html в одну папку /tmp
# второй (public/h/index.html, 23245 Б) затёр первый (public/index.html, 45259 Б),
# и на прод уехала НЕ ТА оболочка.
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== ДО отката (битое состояние) ==="
ls -la public/index.html public/sw.js
echo -n "  версия в index.html: "; grep -c "ASGARD_SHELL_VERSION" public/index.html || true
echo

echo "=== откат из бэкапа /tmp/rollback-logs72h (снят перед установкой) ==="
cp /tmp/rollback-logs72h/index.html public/index.html
cp /tmp/rollback-logs72h/sw.js public/sw.js
echo "  восстановлено"
echo

echo "=== ПОСЛЕ отката ==="
ls -la public/index.html public/sw.js
echo -n "  index версия: "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  sw версия:    "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo

echo "=== shell_guard ==="
python3 tools/shell_guard.py 2>&1 | tail -3 || true
echo

echo "=== HTTP отдаёт? ==="
curl -s -o /dev/null -w "  / : HTTP %{http_code} size=%{size_download}\n" http://127.0.0.1:3000/ -H "Host: asgard-crm.ru"
curl -s http://127.0.0.1:3000/ -H "Host: asgard-crm.ru" | grep -o "ASGARD_SHELL_VERSION = '[^']*'" | head -1
