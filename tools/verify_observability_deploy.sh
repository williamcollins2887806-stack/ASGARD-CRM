#!/bin/bash
P=/var/www/asgard-crm
cd "$P"
echo "======================================================"
echo " ПОСТ-ДЕПЛОЙНАЯ ПРОВЕРКА: приёмник ошибок"
echo "======================================================"
echo
echo "=== 1. Версии оболочки ==="
echo -n "  /  index: "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  /  sw:    "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo -n "  /h/ index:"; grep -o "SHELL_VERSION = '[^']*'" public/h/index.html | head -1
echo -n "  /h/ sw:   "; grep -o "SHELL_VERSION = '[^']*'" public/h/sw.js | head -1
echo
echo "=== 2. Группировка на месте во всех трёх клиентах ==="
echo -n "  vanilla client-error-log.js: "; grep -c "GROUP_WINDOW_MS" public/assets/js/client-error-log.js
echo -n "  /m/ бандл:                   "; grep -l "group_key" public/m/assets/reportClientError-*.js 2>/dev/null | wc -l
echo -n "  /v2/ бандл:                  "; grep -l "group_key" public/v2/assets/*.js 2>/dev/null | wc -l
echo
echo "=== 3. Сервер: лимит и личность ==="
echo -n "  max: 120:            "; grep -c "max: 120" src/routes/client-errors.js
echo -n "  bucketingIdentity:   "; grep -c "bucketingIdentity" src/routes/client-errors.js
echo -n "  count/group_key:     "; grep -c "group_key" src/routes/client-errors.js
echo
echo "=== 4. Чужое не затёрто (прод-уникальные) ==="
for f in src/services/pm-duty.js src/services/_t_report.js public/assets/js/ting_room_core.js public/personal_kanban.js public/assets/js/huginn_dock.css; do
  printf "  %-42s %s\n" "$f" "$(md5sum $f 2>/dev/null | cut -d' ' -f1)"
done
echo
echo "=== 5. Старые чанки мобилки живы (кэш клиентов) ==="
echo -n "  файлов в /m/assets: "; ls public/m/assets | wc -l
for f in DirectorsInbox-CEAD2F0U.js FieldPinSetup-D-2d2iSZ.js vendor-react-ClAD8ofx.js index-C7Y7Jeei.js; do
  if [ -f "public/m/assets/$f" ]; then echo "  есть: $f"; else echo "  ПРОПАЛ: $f"; fi
done
echo
echo "=== 6. Все ссылки index.html /m/ живые? ==="
missing=0
for ref in $(grep -o '/m/assets/[A-Za-z0-9_.-]*' public/m/index.html | sort -u); do
  [ -f "public${ref}" ] || { echo "  ОТСУТСТВУЕТ: $ref"; missing=$((missing+1)); }
done
echo "  отсутствующих: $missing"
echo
echo "=== 7. HTTP ==="
for u in / /h/ /m/ /v2/ /api/health; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo ERR)
  echo "  $code  $u"
done
echo
echo "=== 8. Приёмник ошибок отвечает? ==="
code=$(curl -s -k -o /dev/null -w "%{http_code}" -X POST "https://asgard-crm.ru/api/client-errors" \
  -H "Content-Type: application/json" -H "Authorization: Bearer x.y.z" \
  -d '{"source":"vanilla","kind":"js","message":"deploy-smoke","count":3}' \
  --resolve "asgard-crm.ru:443:127.0.0.1")
echo "  POST /api/client-errors → $code (ждём 204)"
echo
echo "=== 9. Сработала ли группировка в логе? ==="
sleep 2
journalctl -u asgard-crm --since "2 minutes ago" --no-pager 2>/dev/null | grep "deploy-smoke" | tail -2 | cut -c1-260
echo
echo "=== 10. Ошибки после выкатки ==="
echo -n "  level:50 за 5 мин: "; journalctl -u asgard-crm --since "5 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || echo 0
echo -n "  Cannot find module: "; journalctl -u asgard-crm --since "5 minutes ago" --no-pager 2>/dev/null | grep -c "Cannot find module" || echo 0
echo -n "  сервис: "; systemctl is-active asgard-crm
echo -n "  рестартов: "; systemctl show asgard-crm -p NRestarts --value
