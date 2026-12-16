#!/bin/bash
# Деплой батча «логи 72ч» на прод.
# Порядок: бэкенд → ассеты → оболочка (shell last, чтобы ?v= указывал на уже залитые файлы).
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== 0. ДО ==="
git rev-parse HEAD
grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
systemctl is-active asgard-crm

echo
echo "=== 1. бэкенд: заменяю 3 файла ==="
for f in src/routes/director-analytics.js src/routes/field-academy.js src/routes/tenders-registry.js; do
  echo -n "  $f  "
  if node --check "$f" 2>/dev/null; then echo "синтаксис OK"; else echo "СИНТАКСИС БИТ"; exit 1; fi
done

echo
echo "=== 2. проверка загружаемости графа роутов ДО рестарта ==="
if node -e "require('./src/routes/director-analytics');require('./src/routes/field-academy');require('./src/routes/tenders-registry');" 2>/dev/null; then
  echo "  все три модуля грузятся — можно рестартить"
else
  echo "  ОШИБКА: модуль не грузится, откат"
  exit 1
fi

echo
echo "=== 3. рестарт сервиса ==="
systemctl restart asgard-crm
sleep 6
echo -n "  статус: "; systemctl is-active asgard-crm
echo -n "  рестартов: "; systemctl show asgard-crm -p NRestarts --value

echo
echo "=== 4. health ==="
for i in 1 2 3 4 5; do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health || echo 000)
  echo "  попытка $i: HTTP $code"
  [ "$code" = "200" ] && break
  sleep 2
done

echo
echo "=== 5. ошибки за 2 минуты после рестарта ==="
journalctl -u asgard-crm --since "2 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || echo 0
