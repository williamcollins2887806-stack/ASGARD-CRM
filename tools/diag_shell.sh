#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
echo "=== размеры оболочки:"
wc -c public/index.html public/h/index.html public/sw.js public/h/sw.js
echo
echo "=== версии:"
grep -o "SHELL_VERSION = '[0-9.]*'" public/sw.js | head -1
grep -o "SHELL_VERSION = '[0-9.]*'" public/h/sw.js | head -1
grep -o "ASGARD_SHELL_VERSION = '[0-9.]*'" public/index.html | head -1
echo
echo "=== первые строки h/index.html:"
head -6 public/h/index.html
echo
echo "=== есть ли в h/index.html признак Хугинна (не CRM):"
grep -c 'huginn' public/h/index.html || true
grep -c 'asgard_smeta' public/h/index.html || true
echo
echo "=== что отдаёт сервер на / и /h/:"
curl -s -o /dev/null -w "root=%{http_code} size=%{size_download}\n" http://127.0.0.1:3000/
curl -s -o /dev/null -w "h=%{http_code} size=%{size_download}\n" http://127.0.0.1:3000/h/
echo
echo "=== заголовок / :"
curl -s http://127.0.0.1:3000/ | head -12
