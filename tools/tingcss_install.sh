#!/bin/bash
# Установка ting.css, ting-tv.css, ting_media_profile.js
set -euo pipefail
cd /var/www/asgard-crm || exit 1

TS=$(date +%Y%m%d-%H%M%S)
SNAP="/root/snapshots/tingcss-$TS"
mkdir -p "$SNAP/public/assets/css" "$SNAP/public/assets/js"
cp -a public/assets/css/ting.css public/assets/css/ting-tv.css "$SNAP/public/assets/css/" 2>/dev/null || true
cp -a public/assets/js/ting_media_profile.js "$SNAP/public/assets/js/" 2>/dev/null || true
echo "снимок: $SNAP"

rm -rf /tmp/tingcss && mkdir -p /tmp/tingcss
tar -xf /tmp/tingcss.tar -C /tmp/tingcss

echo "=== установка ==="
install -m 664 /tmp/tingcss/assets/css/ting.css public/assets/css/ting.css
install -m 664 /tmp/tingcss/assets/css/ting-tv.css public/assets/css/ting-tv.css
install -m 664 /tmp/tingcss/assets/js/ting_media_profile.js public/assets/js/ting_media_profile.js
chown www-data:www-data public/assets/css/ting.css public/assets/css/ting-tv.css \
  public/assets/js/ting_media_profile.js 2>/dev/null || true

echo "=== md5 после ==="
md5sum public/assets/css/ting.css public/assets/css/ting-tv.css public/assets/js/ting_media_profile.js

echo "=== токены Orb на месте? ==="
grep -c "ting-depth-base" public/assets/css/ting.css
grep -c "maxBitrate: 142000" public/assets/js/ting_media_profile.js || echo "0"

rm -rf /tmp/tingcss /tmp/tingcss.tar
echo "временное убрано"
