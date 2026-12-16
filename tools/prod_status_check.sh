#!/bin/bash
cd /var/www/asgard-crm || exit 1
echo "=== служба ==="
systemctl is-active asgard-crm
echo "=== версия оболочки ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html
echo "=== АПК ==="
md5sum public/asgard-ting-tv.apk
stat -c '%s байт' public/asgard-ting-tv.apk
echo "=== последняя активность ТВ в логах (сутки) ==="
journalctl -u asgard-crm --since "1 day ago" --no-pager 2>/dev/null | grep -c "TING-DIAG"
echo "=== есть ли за последние 2 часа ==="
journalctl -u asgard-crm --since "2 hours ago" --no-pager 2>/dev/null | grep -c "TING-DIAG"
