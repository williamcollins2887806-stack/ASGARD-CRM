#!/bin/bash
# Куда распаковалось? Разбираемся и кладём правильно.
cd /var/www/asgard-crm || exit 1

echo "=== что появилось в корне ==="
ls -la assets ting ting-tv 2>/dev/null | head -20

echo
echo "=== ищем распакованные файлы ==="
for f in assets/js/ting_icon_paths.js assets/icons/ting-sprite.svg assets/js/ting_icons.js \
         ting/index.html ting-tv/index.html; do
  if [ -f "$f" ]; then
    echo "$f  ->  $(stat -c%s "$f") Б  md5=$(md5sum "$f" | cut -c1-12)"
  else
    echo "$f  НЕТ"
  fi
done

echo
echo "=== правильные места ==="
for f in public/assets/js/ting_icon_paths.js public/assets/icons/ting-sprite.svg \
         public/assets/js/ting_icons.js public/ting/index.html public/ting-tv/index.html; do
  if [ -f "$f" ]; then
    echo "$f  ->  $(stat -c%s "$f") Б  md5=$(md5sum "$f" | cut -c1-12)"
  else
    echo "$f  НЕТ"
  fi
done
