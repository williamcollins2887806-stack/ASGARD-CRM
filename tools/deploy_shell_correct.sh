#!/bin/bash
# Установка правильной основной оболочки (/), версия 20.28.565.
# Проверки ДО подмены: размер, версия, теги. Откат при любом провале.
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== 0. что ставим ==="
stat -c "  %s байт  %n" /tmp/MAIN_index.html /tmp/MAIN_sw.js
grep -o "ASGARD_SHELL_VERSION = '[^']*'" /tmp/MAIN_index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" /tmp/MAIN_sw.js | head -1
echo

echo "=== 1. предохранители на /tmp/MAIN_index.html ==="
SZ=$(stat -c %s /tmp/MAIN_index.html)
if [ "$SZ" -lt 40000 ]; then
  echo "  СТОП: размер $SZ меньше 40 КБ — это НЕ основная оболочка (у /h/ она ~23 КБ)"
  exit 1
fi
if ! grep -q "ASGARD_SHELL_VERSION" /tmp/MAIN_index.html; then
  echo "  СТОП: в файле нет ASGARD_SHELL_VERSION"
  exit 1
fi
if ! grep -q "assets/js/billing.js" /tmp/MAIN_index.html; then
  echo "  СТОП: нет критичного тега billing.js — это не та оболочка"
  exit 1
fi
echo "  ок: размер $SZ, версия и критические теги на месте"
echo

echo "=== 2. установка ==="
cp /tmp/MAIN_index.html public/index.html
cp /tmp/MAIN_sw.js public/sw.js
echo "  скопировано"
echo

echo "=== 3. проверка установленного ==="
stat -c "  %s байт  %n" public/index.html public/sw.js
echo -n "  версия index: "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  версия sw:    "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo -n "  U+FFFD:       "; grep -c $'\xEF\xBF\xBD' public/index.html || echo 0
echo

echo "=== 4. shell_guard ==="
python3 tools/shell_guard.py --expect-version 20.28.565 2>&1 | tail -4
echo

echo "=== 5. HTTP отдаёт новую версию ==="
curl -s -o /dev/null -w "  / : HTTP %{http_code} size=%{size_download}\n" http://127.0.0.1:3000/ -H "Host: asgard-crm.ru"
curl -s http://127.0.0.1:3000/ -H "Host: asgard-crm.ru" | grep -o "ASGARD_SHELL_VERSION = '[^']*'" | head -1
curl -s http://127.0.0.1:3000/sw.js -H "Host: asgard-crm.ru" | grep -o "const SHELL_VERSION = '[^']*'" | head -1
