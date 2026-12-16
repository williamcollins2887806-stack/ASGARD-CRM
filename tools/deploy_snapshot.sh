#!/bin/bash
# Pre-deploy snapshot. Только чтение исходников + архив, ничего не меняет.
set -e
S="/root/snapshots/asgard-pre-deploy-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$S"
cd /var/www/asgard-crm

tar czf "$S/backend.tar.gz" src public/index.html public/sw.js nginx.conf 2>/dev/null || true
tar czf "$S/assets.tar.gz" public/assets 2>/dev/null || true

echo "=== snapshot ==="
echo "$S"
du -sh "$S"/*.tar.gz
echo
echo "=== текущее состояние прода ДО деплоя ==="
echo -n "HEAD:            "; git rev-parse HEAD
echo -n "shell version:   "; grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
echo -n "sw version:      "; grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo -n "сервис:          "; systemctl is-active asgard-crm
echo -n "запущен:         "; systemctl show asgard-crm -p ActiveEnterTimestamp --value
echo -n "рестартов:       "; systemctl show asgard-crm -p NRestarts --value
echo
echo "=== контрольные md5 (6 файлов к замене) ==="
md5sum src/routes/director-analytics.js src/routes/field-academy.js src/routes/tenders-registry.js public/assets/js/db.js public/assets/js/warehouse-v2-equipment.js 2>/dev/null
