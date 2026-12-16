#!/bin/bash
P=/var/www/asgard-crm
cd "$P"
echo "=== ПРОД: что уже есть ==="
echo -n "  версия:                    "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "  index.html размер:         "; stat -c %s public/index.html
echo -n "  server: max 120 + identity:"; grep -c "max: 120" src/routes/client-errors.js
echo -n "  server: count/group_key:   "; grep -c "group_key" src/routes/client-errors.js
echo -n "  client: группировка:       "; grep -c "GROUP_WINDOW_MS" public/assets/js/client-error-log.js
echo -n "  client размер:             "; stat -c %s public/assets/js/client-error-log.js
echo
echo "=== ПРОД: /m/ бандл (есть ли группировка) ==="
grep -l "group_key" public/m/assets/reportClientError-*.js 2>/dev/null | head -3
echo -n "  файлов /m/assets: "; ls public/m/assets | wc -l
echo
echo "=== ПРОД: /v2/ бандл ==="
grep -l "group_key" public/v2/assets/*.js 2>/dev/null | head -3
echo
echo "=== ПРОД: работает ли новый лимит? (проверка по коду модуля) ==="
grep -n "max: 120" src/routes/client-errors.js
echo
echo "=== ПРОД: последние рестарты ==="
journalctl -u asgard-crm --since "2 hours ago" --no-pager 2>/dev/null | grep -E "Stopping asgard|Started asgard" | tail -4
echo -n "  сервис: "; systemctl is-active asgard-crm
echo -n "  запущен: "; systemctl show asgard-crm -p ActiveEnterTimestamp --value
