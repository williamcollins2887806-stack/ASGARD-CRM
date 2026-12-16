#!/bin/bash
# Установка нового АПК на прод с проверкой хэша
set -euo pipefail
cd /var/www/asgard-crm || exit 1

NEW=/tmp/asgard-ting-tv-new.apk
TARGET=public/asgard-ting-tv.apk
EXPECT=77c3ec1eeb24aaf4df14dedf3883485e

echo "=== проверка загруженного ==="
got=$(md5sum "$NEW" | cut -d' ' -f1)
echo "новый: $got"
[ "$got" = "$EXPECT" ] || { echo "ПРОВАЛ: хэш не совпал"; exit 1; }

echo "=== снимок старого ==="
TS=$(date +%Y%m%d-%H%M%S)
cp -a "$TARGET" "/root/snapshots/asgard-ting-tv-$TS.apk" 2>/dev/null || true
echo "снимок: /root/snapshots/asgard-ting-tv-$TS.apk"

echo "=== установка ==="
install -m 664 "$NEW" "$TARGET"
chown www-data:www-data "$TARGET" 2>/dev/null || true
rm -f "$NEW"

echo "=== результат ==="
ls -l "$TARGET"
md5sum "$TARGET"
echo -n "HTTP: "
curl -sk -o /dev/null -w '%{http_code}\n' https://asgard-crm.ru/asgard-ting-tv.apk
echo -n "размер по HTTP: "
curl -sk -o /dev/null -w '%{size_download}\n' https://asgard-crm.ru/asgard-ting-tv.apk
