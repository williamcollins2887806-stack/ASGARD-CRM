#!/bin/bash
set -euo pipefail
cd /var/www/asgard-crm

EXPECT=30ba28923863184325033fec186b0ad6
got=$(md5sum /tmp/apk15.apk | cut -d' ' -f1)
if [ "$got" != "$EXPECT" ]; then
  echo "ПРОВАЛ: $got"
  exit 1
fi

cp -a public/asgard-ting-tv.apk "/root/snapshots/ting-before-layout-$(date +%H%M%S).apk" 2>/dev/null || true
install -m 664 /tmp/apk15.apk public/asgard-ting-tv.apk
chown www-data:www-data public/asgard-ting-tv.apk 2>/dev/null || true
rm -f /tmp/apk15.apk

md5sum public/asgard-ting-tv.apk
stat -c '%s байт' public/asgard-ting-tv.apk
echo -n "HTTP: "
curl -sk -o /dev/null -w '%{http_code}\n' https://asgard-crm.ru/asgard-ting-tv.apk
echo -n "размер по HTTP: "
curl -sk -o /dev/null -w '%{size_download}\n' https://asgard-crm.ru/asgard-ting-tv.apk
