#!/bin/bash
# Скачивает прод-оболочки во временный каталог для построчной сверки
cd /var/www/asgard-crm || exit 1
DEST=/tmp/prod-shell-compare
rm -rf "$DEST"
mkdir -p "$DEST/public/h" "$DEST/public/ting" "$DEST/public/ting-tv" "$DEST/public/assets/js"
for f in public/index.html public/sw.js \
         public/h/index.html public/h/sw.js \
         public/ting/index.html public/ting-tv/index.html \
         public/assets/js/ting_icons.js; do
  cp -a "$f" "$DEST/$f" 2>/dev/null && echo "скачан $f"
done
echo "DEST=$DEST"
