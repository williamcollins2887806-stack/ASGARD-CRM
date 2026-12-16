#!/bin/bash
P=/var/www/asgard-crm
cd "$P"
echo "=== h/ (вторая оболочка) — должна быть 565 ==="
grep -o "SHELL_VERSION[^,;]*" public/h/sw.js | head -1
grep -o "SHELL_VERSION = '[^']*'" public/h/index.html | head -1
echo
echo "=== h/: размер (должен остаться ~23 КБ, его НЕ затирали) ==="
stat -c "  %s %n" public/h/index.html public/h/sw.js
echo
echo "=== /m/ мобилка ==="
grep -o 'assets/index-[A-Za-z0-9_-]*\.js' public/m/index.html | head -1
ls -la --time-style=+%F_%T public/m/index.html
echo -n "  already_passed в бандле: "
grep -l "already_passed" public/m/assets/FieldAcademyQuiz-*.js 2>/dev/null | head -1 || echo "нет"
echo
echo "=== все три оболочки отдаются? ==="
for u in / /h/ /m/; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  $u"
done
echo
echo "=== ошибки за 5 минут ==="
journalctl -u asgard-crm --since "5 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || echo 0
