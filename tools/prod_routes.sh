#!/bin/bash
# Есть ли эндпоинты в прод-бэкенде? Проверяем регистрацию роутов в исходниках.
cd /var/www/asgard-crm || exit 1
echo "=== директория routes на проде ==="
ls -1 src/routes 2>/dev/null | head -30
echo
echo "=== ищем регистрацию meetings / protocols / calendar ==="
for pat in meetings protocols calendar thing; do
  n=$(grep -rl "\"/api/$pat\|'/api/$pat\|/$pat" src/routes src/index.js 2>/dev/null | wc -l)
  printf 'api/%-12s файлов с упоминанием: %s\n' "$pat" "$n"
done
echo
echo "=== какие роуты зарегистрированы в прод src/index.js ==="
grep -oE "register\([A-Za-z]+, *\{ *prefix: *['\"][^'\"]+" src/index.js 2>/dev/null | head -40
