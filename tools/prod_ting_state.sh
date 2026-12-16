#!/bin/bash
# Точечная проверка: что именно осталось залить
cd /var/www/asgard-crm || exit 1

echo "=== прод sw.js / index.html версия ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html

echo
echo "=== ссылки на файлы иконок в прод index.html ==="
grep -oE 'assets/js/ting_icon_paths\.js[^"]*' public/index.html | head -2
grep -oE 'assets/js/ting_icons\.js[^"]*' public/index.html | head -2

echo
echo "=== ссылки в прод ting/index.html ==="
grep -oE '/?assets/js/ting_icon[a-z_]*\.js[^"]*' public/ting/index.html | head -3

echo
echo "=== файлы иконок: есть/нет ==="
for f in public/assets/js/ting_icon_paths.js public/assets/icons/ting-sprite.svg public/assets/js/ting_icons.js; do
  if [ -f "$f" ]; then
    echo "$f  ЕСТЬ  $(stat -c%s "$f") Б  md5=$(md5sum "$f" | cut -c1-12)"
  else
    echo "$f  НЕТ"
  fi
done

echo
echo "=== ting_icons.js: solid или stroke ==="
echo -n "stroke: "; grep -c 'stroke=' public/assets/js/ting_icons.js 2>/dev/null || echo 0
echo -n "TingIconPaths: "; grep -c 'TingIconPaths' public/assets/js/ting_icons.js 2>/dev/null || echo 0
