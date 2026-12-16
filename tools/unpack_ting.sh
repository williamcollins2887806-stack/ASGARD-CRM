#!/bin/bash
# Распаковка и проверка Тинга на проде
set -euo pipefail
cd /var/www/asgard-crm || exit 1

echo "=== содержимое архива ==="
tar -tf /tmp/ting-593.tar

echo
echo "=== распаковка ==="
tar -xf /tmp/ting-593.tar -C /var/www/asgard-crm
echo "распаковано"

chown -R www-data:www-data public/assets/js/ting_icon_paths.js \
  public/assets/js/ting_icons.js public/assets/icons/ting-sprite.svg \
  public/ting/index.html public/ting-tv/index.html 2>/dev/null || true

echo
echo "=== после распаковки ==="
md5sum public/assets/js/ting_icon_paths.js public/assets/js/ting_icons.js \
       public/assets/icons/ting-sprite.svg public/ting/index.html public/ting-tv/index.html
