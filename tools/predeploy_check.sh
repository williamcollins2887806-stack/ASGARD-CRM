#!/bin/bash
P=/var/www/asgard-crm
cd $P
echo "=== HEAD прода ==="
git rev-parse HEAD 2>/dev/null
git log --oneline -1 2>/dev/null
echo
echo "=== версия оболочки на проде ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo
echo "=== сервис ==="
systemctl show asgard-crm -p ActiveEnterTimestamp -p NRestarts
echo
echo "=== mtime ключевых файлов ==="
ls -la --time-style=+%F_%T public/index.html public/sw.js src/routes/director-analytics.js src/routes/tenders-registry.js src/routes/field-academy.js public/assets/js/db.js public/assets/js/warehouse-v2-equipment.js 2>/dev/null
echo
echo "=== есть ли уже мои правки на проде? ==="
echo -n "  aP5.params (дефект, должно быть 0): "; grep -c "aP5.params)" src/routes/director-analytics.js 2>/dev/null
echo -n "  outcome-match-queue роут (должно быть >0): "; grep -c "outcome-match-queue" src/routes/tenders-registry.js 2>/dev/null
echo -n "  already_passed (должно быть >0): "; grep -c "already_passed" src/routes/field-academy.js 2>/dev/null
echo -n "  e.code = err.code в db.js: "; grep -c "e.code = err.code" public/assets/js/db.js 2>/dev/null
echo
echo "=== .last-verified прода ==="
cat tests/reports/.last-verified 2>/dev/null
