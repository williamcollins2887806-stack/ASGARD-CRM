#!/bin/bash
# Снимок прод-файлов перед выкаткой Тинга
set -e
TS=$(date +%Y%m%d-%H%M%S)
DEST="/root/snapshots/ting-deploy-$TS"
mkdir -p "$DEST"
cd /var/www/asgard-crm || exit 1

for f in public/index.html public/sw.js \
         public/h/index.html public/h/sw.js \
         public/ting/index.html public/ting-tv/index.html \
         public/assets/js/ting_icons.js \
         public/assets/js/ting_page.js \
         public/assets/css/ting.css \
         public/assets/css/ting-tv.css \
         public/assets/js/ting_media_profile.js; do
  if [ -f "$f" ]; then
    mkdir -p "$DEST/$(dirname "$f")"
    cp -a "$f" "$DEST/$f"
    echo "снят: $f"
  else
    echo "нет на проде: $f"
  fi
done

echo "$DEST" > /root/snapshots/.last-ting-deploy
echo
echo "SNAPSHOT=$DEST"
echo "файлов: $(find "$DEST" -type f | wc -l)"
