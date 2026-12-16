#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. версии на проде ==="
echo -n "index.html ASGARD_SHELL_VERSION: "; grep -o "ASGARD_SHELL_VERSION *= *'[^']*'" $P/public/index.html | head -1
echo -n "sw.js SHELL_VERSION:             "; grep -o "const SHELL_VERSION = '[^']*'" $P/public/sw.js | head -1
echo -n "index.html файл на диске:        "; grep -o "SHELL_VERSION = \"[^\"]*\"" $P/public/index.html | head -1
echo
echo "=== 2. сколько уникальных ?v= в index.html ==="
grep -o '?v=[0-9.]*' $P/public/index.html | sort -u | head -10
echo
echo "=== 3. внешний HTTP-ответ (какая версия реально уходит) ==="
curl -s -o /dev/null -w "index.html HTTP %{http_code}\n" http://127.0.0.1:3000/ -H "Host: asgard-crm.ru"
curl -s http://127.0.0.1:3000/ -H "Host: asgard-crm.ru" | grep -o "ASGARD_SHELL_VERSION = '[^']*'" | head -1
curl -s http://127.0.0.1:3000/sw.js | grep -o "SHELL_VERSION = '[^']*'" | head -1
echo
echo "=== 4. git HEAD vs last-verified ==="
cd $P && echo -n "HEAD: "; git rev-parse HEAD
echo -n ".last-verified: "; cat tests/reports/.last-verified 2>/dev/null
echo
echo "=== 5. мобильный index.html: cached SW версия ==="
grep -o "SHELL_VERSION[^,;]*" $P/public/m/index.html | head -3
echo
echo "=== 6. сколько /m/index.html отдаётся с каким кэшем ==="
curl -s -D - -o /dev/null http://127.0.0.1:3000/m/ -H "Host: asgard-crm.ru" | head -12
