#!/bin/bash
P=/var/www/asgard-crm
echo "=== /m: поиск маркеров отчёта об ошибках во ВСЕХ бандлах ==="
grep -rl "client-errors" $P/public/m/ 2>/dev/null | head -10
echo "--- installGlobalErrorListeners ---"
grep -rl "installGlobalErrorListeners" $P/public/m/ 2>/dev/null | head -5
echo "--- __asgardClientErrorsInstalled ---"
grep -rl "__asgardClientErrorsInstalled" $P/public/m/ 2>/dev/null | head -5
echo "--- reportClientError фрагмент файла ---"
head -c 600 $P/public/m/assets/reportClientError-D5CPcrE2.js
echo
echo "=== index.html /m: какой entry ==="
grep -o 'assets/[A-Za-z0-9_.-]*\.js' $P/public/m/index.html | head -10
echo "=== mtime /m bundle ==="
ls -la $P/public/m/assets/index-*.js
echo "=== /m assets count ==="
ls $P/public/m/assets/*.js | wc -l
echo "=== ting_page локально: onLocalTrackPublished ==="
grep -c "onLocalTrackPublished" $P/public/assets/js/ting_page.js
grep -n "participant" $P/public/assets/js/ting_page.js | sed -n '1,3p'
echo "=== v2: source of reportClientError в бандле ==="
grep -o "source:\"v2\"\|source:\"m\"\|source:'v2'" $P/public/v2/assets/index-DHe2oG1q.js | head -3
