#!/bin/bash
# Догоняем прод-оболочки до 593 (только номера версий отличаются)
set -euo pipefail
cd /var/www/asgard-crm || exit 1

echo "=== ДО ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/h/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html

TS=$(date +%Y%m%d-%H%M%S)
SNAP="/root/snapshots/shell-593-$TS"
mkdir -p "$SNAP"
cp -a public/index.html public/sw.js public/h/index.html public/h/sw.js "$SNAP/" 2>/dev/null || true
echo "снимок: $SNAP"

echo
echo "=== ЗАМЕНА (файлы уже лежат в /tmp, если залиты) ==="
ls -l /tmp/shell593/ 2>/dev/null || echo "нет /tmp/shell593"
