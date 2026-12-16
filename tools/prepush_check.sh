#!/bin/bash
# Точечная выкатка: только иконки Тинга + оболочки ting/ting-tv
set -euo pipefail
cd /var/www/asgard-crm || exit 1

echo "=== ДО ==="
md5sum public/ting/index.html public/ting-tv/index.html 2>/dev/null
echo -n "ting_icon_paths: "; [ -f public/assets/js/ting_icon_paths.js ] && echo "есть" || echo "НЕТ"
echo -n "ting-sprite: ";      [ -f public/assets/icons/ting-sprite.svg ] && echo "есть" || echo "НЕТ"

mkdir -p /root/snapshots/ting-icons-prepush
cp -a public/ting/index.html /root/snapshots/ting-icons-prepush/ 2>/dev/null || true
cp -a public/ting-tv/index.html /root/snapshots/ting-icons-prepush/ 2>/dev/null || true
cp -a public/assets/js/ting_icons.js /root/snapshots/ting-icons-prepush/ 2>/dev/null || true
echo "снимок сделан: /root/snapshots/ting-icons-prepush"
