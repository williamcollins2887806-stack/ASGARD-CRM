#!/bin/bash
set -euo pipefail
cd /var/www/asgard-crm

EXPECT=5971043afa3bb02fd8c9d4a9c970b784
if [ ! -f /tmp/apk18.apk ]; then
  echo "ПРОВАЛ: /tmp/apk18.apk не найден"
  exit 1
fi

got=$(md5sum /tmp/apk18.apk | cut -d' ' -f1)
echo "получен: $got"
if [ "$got" != "$EXPECT" ]; then
  echo "ПРОВАЛ: хэш не совпал (ожидался $EXPECT)"
  exit 1
fi

cp -a public/asgard-ting-tv.apk "/root/snapshots/ting-crashfix-$(date +%H%M%S).apk" 2>/dev/null || true
install -m 664 /tmp/apk18.apk public/asgard-ting-tv.apk
chown www-data:www-data public/asgard-ting-tv.apk 2>/dev/null || true
rm -f /tmp/apk18.apk

echo "установлено:"
md5sum public/asgard-ting-tv.apk
stat -c '%s байт' public/asgard-ting-tv.apk
echo -n "HTTP: "
curl -sk -o /dev/null -w '%{http_code}\n' https://asgard-crm.ru/asgard-ting-tv.apk
echo -n "размер по HTTP: "
curl -sk -o /dev/null -w '%{size_download}\n' https://asgard-crm.ru/asgard-ting-tv.apk
