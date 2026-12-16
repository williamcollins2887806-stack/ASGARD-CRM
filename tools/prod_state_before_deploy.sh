#!/bin/bash
P=/var/www/asgard-crm
cd "$P"
echo "=== версия и HEAD прода ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
git rev-parse --short HEAD 2>/dev/null
echo
echo "=== mtime файлов, которые будем менять ==="
for f in src/routes/client-errors.js public/assets/js/client-error-log.js public/index.html public/sw.js public/h/index.html public/h/sw.js; do
  [ -f "$f" ] && stat -c "  %y  %s  %n" "$f"
done
echo
echo "=== есть ли уже группировка на проде? ==="
echo -n "  count/group_key в client-errors.js: "; grep -c "group_key" src/routes/client-errors.js 2>/dev/null || echo 0
echo -n "  bucketingIdentity:                 "; grep -c "bucketingIdentity" src/routes/client-errors.js 2>/dev/null || echo 0
echo -n "  группировка в client-error-log.js: "; grep -c "GROUP_WINDOW_MS" public/assets/js/client-error-log.js 2>/dev/null || echo 0
echo
echo "=== состав /m/ и /v2/ ==="
echo -n "  файлов в public/m/assets: "; ls public/m/assets 2>/dev/null | wc -l
echo -n "  файлов в public/v2/assets: "; ls public/v2/assets 2>/dev/null | wc -l
echo
echo "=== сервис ==="
systemctl is-active asgard-crm
systemctl show asgard-crm -p ActiveEnterTimestamp -p NRestarts
