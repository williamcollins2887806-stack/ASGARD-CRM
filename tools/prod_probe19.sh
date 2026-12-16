#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. есть ли файлы, которые искали по /m/assets/assets/ ==="
for f in vendor-react-ClAD8ofx.js FieldPinSetup-D-2d2iSZ.js FieldPinEntry-BbbxDCVP.js DirectorsInbox-CEAD2F0U.js PersonalKanbanV3-BklkCf9u.js; do
  printf "%-40s " "$f"
  if [ -f "$P/public/m/assets/$f" ]; then echo "ЕСТЬ в /m/assets/"; else echo "НЕТ"; fi
done
echo
echo "=== 2. index-C7Y7Jeei.js: как формируются пути чанков ==="
grep -o "\`\?/m/assets/[A-Za-z0-9_.-]*\`\?" $P/public/m/assets/index-C7Y7Jeei.js | head -5
grep -o "\`assets/[A-Za-z0-9_.-]*\`\|\./assets/[A-Za-z0-9_.-]*" $P/public/m/assets/index-C7Y7Jeei.js | head -5
grep -o "import.meta.url\|__vite__mapDeps\|new URL(" $P/public/m/assets/index-C7Y7Jeei.js | head -5
echo
echo "=== 3. конкретные чанки: как они импортируют друг друга ==="
head -c 400 $P/public/m/assets/FieldPinSetup-*.js 2>/dev/null
echo
echo "=== 4. какой из живых чанков ссылается на ./assets ==="
grep -l "\./assets/" $P/public/m/assets/*.js 2>/dev/null | head -5
echo
echo "=== 5. какой UA/IP клиента: 45.115.26.203 — запросы за 13.11 ==="
grep "45.115.26.203" /var/log/nginx/access.log 2>/dev/null | head -5
echo "--- count ---"
grep -c "45.115.26.203" /var/log/nginx/access.log 2>/dev/null
echo
echo "=== 6. /m/index.html: preload ссылки ==="
grep -o 'href="/m/assets/[^"]*"' $P/public/m/index.html | head -10
echo
echo "=== 7. dist-mine / dist: какой index новее ==="
ls -la $P/public/mobile-app/dist/index.html $P/public/mobile-app/dist-mine/index.html 2>/dev/null
grep -o 'assets/index-[A-Za-z0-9_-]*\.js' $P/public/mobile-app/dist/index.html 2>/dev/null | head -2
