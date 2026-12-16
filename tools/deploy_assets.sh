#!/bin/bash
# Установка ассетов и оболочки. Порядок: ассеты → index.html → sw.js.
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== 1. бэкап ==="
mkdir -p /tmp/rollback-logs72h/assets
cp public/assets/js/db.js /tmp/rollback-logs72h/assets/ 2>/dev/null || true
cp public/assets/js/warehouse-v2-equipment.js /tmp/rollback-logs72h/assets/ 2>/dev/null || true
cp public/index.html /tmp/rollback-logs72h/ 2>/dev/null || true
cp public/sw.js /tmp/rollback-logs72h/ 2>/dev/null || true
echo "  ок"
echo

echo "=== 2. ассеты ==="
cp /tmp/db.js public/assets/js/db.js
cp /tmp/warehouse-v2-equipment.js public/assets/js/warehouse-v2-equipment.js
echo "  db.js + warehouse-v2-equipment.js установлены"
echo

echo "=== 3. проверка кодировки (U+FFFD = 0, mojibake = 0) ==="
for f in public/assets/js/db.js public/assets/js/warehouse-v2-equipment.js; do
  bad=$(grep -c $'\xEF\xBF\xBD' "$f" 2>/dev/null || echo 0)
  echo "  $f : U+FFFD=$bad"
done
echo

echo "=== 4. синтаксис JS ==="
for f in public/assets/js/db.js public/assets/js/warehouse-v2-equipment.js; do
  if node --check "$f"; then echo "  OK $f"; else echo "  БИТ $f"; exit 1; fi
done
echo

echo "=== 5. признаки правок ==="
echo -n "  e.code = err.code:       "; grep -c "e\.code = err\.code" public/assets/js/db.js
echo -n "  showModal недоступен:    "; grep -c "showModal недоступен" public/assets/js/warehouse-v2-equipment.js
echo

echo "=== 6. оболочка ==="
cp /tmp/index.html public/index.html
cp /tmp/sw.js public/sw.js
echo -n "  index версия: "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  sw версия:    "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo

echo "=== 7. h/ (второй shell) ==="
if [ -f /tmp/h-index.html ]; then echo "  есть"; else echo "  пропускаю (не загружен отдельно)"; fi
echo

echo "=== 8. shell_guard на проде ==="
python3 tools/shell_guard.py --expect-version 20.28.565 2>&1 | tail -5 || echo "  (shell_guard недоступен)"
