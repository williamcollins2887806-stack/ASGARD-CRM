#!/bin/bash
set -euo pipefail
cd /var/www/asgard-crm

EXPECT=6f3ae7d9e2db56092efe181b05503899
got=$(md5sum /tmp/apk13.apk | cut -d' ' -f1)
if [ "$got" != "$EXPECT" ]; then
  echo "ПРОВАЛ: хэш $got != $EXPECT"
  exit 1
fi

echo "снимок прежнего АПК"
cp -a public/asgard-ting-tv.apk "/root/snapshots/asgard-ting-tv-before-rate-$(date +%H%M%S).apk" 2>/dev/null || true

echo "установка"
install -m 664 /tmp/apk13.apk public/asgard-ting-tv.apk
chown www-data:www-data public/asgard-ting-tv.apk 2>/dev/null || true
rm -f /tmp/apk13.apk

echo "проверка"
md5sum public/asgard-ting-tv.apk
stat -c '%s байт' public/asgard-ting-tv.apk
echo -n "HTTP: "
curl -sk -o /dev/null -w '%{http_code}\n' https://asgard-crm.ru/asgard-ting-tv.apk
echo -n "размер по HTTP: "
curl -sk -o /dev/null -w '%{size_download}\n' https://asgard-crm.ru/asgard-ting-tv.apk
