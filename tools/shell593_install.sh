#!/bin/bash
# Распаковка оболочек 593 в правильные места (public/)
set -euo pipefail
cd /var/www/asgard-crm || exit 1

TS=$(date +%Y%m%d-%H%M%S)
SNAP="/root/snapshots/shell593-$TS"
mkdir -p "$SNAP/public/h"
cp -a public/index.html public/sw.js "$SNAP/public/" 2>/dev/null || true
cp -a public/h/index.html public/h/sw.js "$SNAP/public/h/" 2>/dev/null || true
echo "снимок: $SNAP"

echo
echo "=== ДО ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html

echo
echo "=== распаковка во временный каталог ==="
rm -rf /tmp/shell593 && mkdir -p /tmp/shell593
tar -xf /tmp/shell593.tar -C /tmp/shell593
find /tmp/shell593 -type f | sed 's|/tmp/shell593/||'

echo
echo "=== установка ==="
install -m 664 /tmp/shell593/index.html    public/index.html
install -m 664 /tmp/shell593/sw.js         public/sw.js
install -m 664 /tmp/shell593/h/index.html  public/h/index.html
install -m 664 /tmp/shell593/h/sw.js       public/h/sw.js
chown www-data:www-data public/index.html public/sw.js public/h/index.html public/h/sw.js 2>/dev/null || true

echo
echo "=== ПОСЛЕ ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/h/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html
md5sum public/index.html public/sw.js public/h/index.html public/h/sw.js

rm -rf /tmp/shell593 /tmp/shell593.tar
echo "временное убрано"
