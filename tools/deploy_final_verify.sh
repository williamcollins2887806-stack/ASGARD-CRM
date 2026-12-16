#!/bin/bash
P=/var/www/asgard-crm
cd "$P"

echo "=========================================="
echo " ПОСТ-ДЕПЛОЙНАЯ ПРОВЕРКА 20.28.565"
echo "=========================================="
echo

echo "=== 1. Сервис ==="
echo -n "  статус:    "; systemctl is-active asgard-crm
echo -n "  запущен:   "; systemctl show asgard-crm -p ActiveEnterTimestamp --value
echo -n "  рестартов: "; systemctl show asgard-crm -p NRestarts --value
echo

echo "=== 2. Версии оболочки ==="
echo -n "  /  index: "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  /  sw:    "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo -n "  /h/ index:"; grep -o "SHELL_VERSION = '[^']*'" public/h/index.html | head -1
echo -n "  /h/ sw:   "; grep -o "SHELL_VERSION = '[^']*'" public/h/sw.js | head -1
echo

echo "=== 3. Шесть дефектов закрыты? ==="
echo -n "  1) aP5.params (было 1, надо 0):        "; grep -c "aP5\.params)" src/routes/director-analytics.js || echo 0
echo -n "  2) e.code = err.code в db.js:          "; grep -c "e\.code = err\.code" public/assets/js/db.js
echo -n "  3) showModal недоступен (явный отказ): "; grep -c "showModal недоступен" public/assets/js/warehouse-v2-equipment.js
echo -n "  4) nginx rewrite /m/assets/assets/:    "; grep -c "rewrite \^/m/assets/assets" /etc/nginx/sites-enabled/asgard-crm
echo -n "  5) outcome-match роуты:                "; grep -c "outcome-match-queue" src/routes/tenders-registry.js
echo -n "  6) already_passed в field-academy:     "; grep -c "already_passed" src/routes/field-academy.js
echo

echo "=== 4. HTTP-проверки через nginx (443) ==="
for u in / /h/ /m/ /api/health; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo ERR)
  echo "  $code  $u"
done
echo

echo "=== 5. Роуты очереди (401 = есть, 404 = нет) ==="
echo -n "  GET queue:    "; curl -s -o /dev/null -w "%{http_code}\n" -k "https://asgard-crm.ru/api/tenders/registry/outcome-match-queue" --resolve "asgard-crm.ru:443:127.0.0.1"
echo -n "  POST accept:  "; curl -s -o /dev/null -w "%{http_code}\n" -k -X POST "https://asgard-crm.ru/api/tenders/registry/outcome-match-queue/1/accept" -H "Content-Type: application/json" -d '{}' --resolve "asgard-crm.ru:443:127.0.0.1"
echo -n "  POST reject:  "; curl -s -o /dev/null -w "%{http_code}\n" -k -X POST "https://asgard-crm.ru/api/tenders/registry/outcome-match-queue/1/reject" -H "Content-Type: application/json" -d '{}' --resolve "asgard-crm.ru:443:127.0.0.1"
echo

echo "=== 6. Двойной путь мобилки (страховка) ==="
for u in /m/assets/assets/vendor-react-ClAD8ofx.js /m/assets/assets/FieldPinSetup-D-2d2iSZ.js; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo ERR)
  echo "  $code  $u"
done
echo

echo "=== 7. shell_guard ==="
python3 tools/shell_guard.py --expect-version 20.28.565 2>&1 | tail -2
echo

echo "=== 8. Ошибки за 15 минут ==="
n=$(journalctl -u asgard-crm --since "15 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || true)
echo "  level:50 = $n"
journalctl -u asgard-crm --since "15 minutes ago" --no-pager 2>/dev/null | grep '"level":50' | tail -3 || true
echo

echo "=== 9. Циклы rewrite после фикса ==="
tail -50 /var/log/nginx/error.log 2>/dev/null | grep "redirection cycle" | tail -2 || echo "  нет"
