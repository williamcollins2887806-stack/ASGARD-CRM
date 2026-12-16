#!/bin/bash
# Перенос распакованных файлов из корня в public/ и проверка
set -euo pipefail
cd /var/www/asgard-crm || exit 1

echo "=== перенос ==="
install -m 664 assets/js/ting_icon_paths.js public/assets/js/ting_icon_paths.js
install -m 664 assets/js/ting_icons.js      public/assets/js/ting_icons.js
install -m 664 assets/icons/ting-sprite.svg public/assets/icons/ting-sprite.svg
install -m 664 ting/index.html              public/ting/index.html
install -m 664 ting-tv/index.html           public/ting-tv/index.html
echo "перенесено"

echo
echo "=== убираем распакованный мусор из корня ==="
rm -rf assets ting ting-tv
rm -f /tmp/ting-593.tar
echo "убрано"

echo
echo "=== права и владелец ==="
chown www-data:www-data public/assets/js/ting_icon_paths.js \
  public/assets/js/ting_icons.js public/assets/icons/ting-sprite.svg \
  public/ting/index.html public/ting-tv/index.html 2>/dev/null || true
ls -l public/assets/js/ting_icon_paths.js public/assets/icons/ting-sprite.svg \
      public/assets/js/ting_icons.js public/ting/index.html public/ting-tv/index.html

echo
echo "=== md5 после переноса ==="
md5sum public/assets/js/ting_icon_paths.js public/assets/js/ting_icons.js \
       public/assets/icons/ting-sprite.svg public/ting/index.html public/ting-tv/index.html

echo
echo "=== версии в оболочках ==="
grep -m1 -oE '\?v=[0-9.]+' public/ting/index.html | head -1
grep -m1 -oE '\?v=[0-9.]+' public/ting-tv/index.html | head -1
