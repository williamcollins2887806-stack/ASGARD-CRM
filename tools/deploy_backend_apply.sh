#!/bin/bash
# Установка бэкенда из /tmp с проверкой графа ДО рестарта. Откат при ошибке.
set -e
P=/var/www/asgard-crm
cd "$P"
SNAP=$(ls -d /root/snapshots/asgard-pre-deploy-* 2>/dev/null | tail -1)
echo "=== snapshot для отката: $SNAP ==="
echo

echo "=== 1. бэкап текущих версий ==="
mkdir -p /tmp/rollback-logs72h
cp src/routes/director-analytics.js /tmp/rollback-logs72h/
cp src/routes/field-academy.js /tmp/rollback-logs72h/
cp src/routes/tenders-registry.js /tmp/rollback-logs72h/
echo "  сохранено в /tmp/rollback-logs72h"
echo

echo "=== 2. установка ==="
cp /tmp/director-analytics.js src/routes/director-analytics.js
cp /tmp/field-academy.js src/routes/field-academy.js
cp /tmp/tenders-registry.js src/routes/tenders-registry.js
echo "  скопировано"
echo

echo "=== 3. синтаксис ==="
for f in src/routes/director-analytics.js src/routes/field-academy.js src/routes/tenders-registry.js; do
  if node --check "$f"; then echo "  OK $f"; else echo "  БИТ $f → откат"; cp /tmp/rollback-logs72h/*.js src/routes/; exit 1; fi
done
echo

echo "=== 4. граф роутов грузится? (главный гейт: модуль без missing require) ==="
if node -e "require('./src/routes/director-analytics');require('./src/routes/field-academy');require('./src/routes/tenders-registry');"; then
  echo "  OK — все три модуля грузятся"
else
  echo "  ОШИБКА ЗАГРУЗКИ → откат"
  cp /tmp/rollback-logs72h/*.js src/routes/
  echo "  откатано"
  exit 1
fi
echo

echo "=== 5. рестарт ==="
systemctl restart asgard-crm
for i in $(seq 1 10); do
  sleep 2
  st=$(systemctl is-active asgard-crm)
  if [ "$st" = "active" ]; then break; fi
  echo "  ждём... ($i) $st"
done
echo -n "  статус: "; systemctl is-active asgard-crm
echo -n "  рестартов: "; systemctl show asgard-crm -p NRestarts --value
echo

echo "=== 6. health ==="
for i in $(seq 1 8); do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health || echo 000)
  echo "  попытка $i: HTTP $code"
  [ "$code" = "200" ] && break
  sleep 2
done
echo

echo "=== 7. ошибки за 2 мин после рестарта (level 50) ==="
n=$(journalctl -u asgard-crm --since "2 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || true)
echo "  level:50 = $n"
echo
echo "=== 8. признаки новых дефектов на проде ==="
echo -n "  aP5.params (должно 0):          "; grep -c "aP5\.params)" src/routes/director-analytics.js || echo 0
echo -n "  outcome-match роут (должно 3):  "; grep -c "outcome-match-queue" src/routes/tenders-registry.js || echo 0
echo -n "  already_passed (должно >0):     "; grep -c "already_passed" src/routes/field-academy.js || echo 0
