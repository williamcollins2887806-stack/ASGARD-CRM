#!/bin/bash
# Установка /h/ оболочки (вторая, 23 КБ). Предохранитель: НЕ должна быть 45 КБ.
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== 1. предохранители ==="
SZ=$(stat -c %s /tmp/H_index.html)
if [ "$SZ" -gt 30000 ]; then
  echo "  СТОП: $SZ байт — это ОСНОВНАЯ оболочка, а не /h/"
  exit 1
fi
if ! grep -q "SHELL_VERSION" /tmp/H_index.html; then
  echo "  СТОП: нет SHELL_VERSION"
  exit 1
fi
echo "  ок: $SZ байт"
echo

echo "=== 2. установка ==="
cp /tmp/H_index.html public/h/index.html
cp /tmp/H_sw.js public/h/sw.js
echo "  скопировано"
echo

echo "=== 3. проверка ==="
stat -c "  %s %n" public/h/index.html public/h/sw.js
echo -n "  версия index: "; grep -o "SHELL_VERSION = '[^']*'" public/h/index.html | head -1
echo -n "  версия sw:    "; grep -o "SHELL_VERSION = '[^']*'" public/h/sw.js | head -1
echo

echo "=== 4. shell_guard (обе оболочки) ==="
python3 tools/shell_guard.py --expect-version 20.28.565 2>&1 | tail -3
echo

echo "=== 5. HTTP ==="
for u in / /h/; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  $u"
done
curl -s http://127.0.0.1:3000/h/ -H "Host: asgard-crm.ru" | grep -o "SHELL_VERSION = '[^']*'" | head -1
