#!/bin/bash
P=/var/www/asgard-crm/public/m/assets
echo "=== reportClientError bundle: полный размер ==="
wc -c $P/reportClientError-D5CPcrE2.js
echo "=== есть ли install / addEventListener / unhandledrejection ==="
grep -c "installGlobalErrorListeners" $P/reportClientError-D5CPcrE2.js
grep -o "unhandledrejection" $P/reportClientError-D5CPcrE2.js | head -2
grep -o "addEventListener" $P/reportClientError-D5CPcrE2.js | head -5
echo "=== экспорты ==="
tail -c 700 $P/reportClientError-D5CPcrE2.js
echo
echo "=== entry: как вызван модуль (первое упоминание reportClientError) ==="
grep -o ".\{160\}reportClientError-D5CPcrE2.\{160\}" $P/index-C7Y7Jeei.js | head -2
echo "=== entry: __asgardClientErrorsInstalled ==="
grep -c "__asgardClientErrorsInstalled" $P/index-C7Y7Jeei.js
echo "=== entry: есть ли строка 'm' как source ==="
grep -o "source||\`m\`\|source:\`m\`" $P/index-C7Y7Jeei.js | head -3
