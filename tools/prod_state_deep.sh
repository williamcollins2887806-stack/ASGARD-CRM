#!/bin/bash
# Детальная сверка оболочки и иконок
cd /var/www/asgard-crm || exit 1

echo "=== ссылается ли прод index.html на ting_icon_paths.js ==="
grep -c 'ting_icon_paths' public/index.html 2>/dev/null
echo "=== какие ting-скрипты подключены на проде ==="
grep -oE 'assets/js/ting[a-z_]*\.js[^"]*' public/index.html 2>/dev/null | sort -u
echo
echo "=== md5 оболочки на проде ==="
md5sum public/index.html public/sw.js public/h/index.html public/h/sw.js \
       public/ting/index.html public/ting-tv/index.html 2>/dev/null
echo
echo "=== версии по файлам (прод) ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html
grep -m1 -oE '\?v=[0-9.]+' public/ting/index.html | head -1
grep -m1 -oE '\?v=[0-9.]+' public/ting-tv/index.html | head -1
echo
echo "=== размер и md5 файлов иконок на проде ==="
for f in public/assets/js/ting_icons.js public/assets/js/ting_icon_paths.js public/assets/icons/ting-sprite.svg; do
  if [ -f "$f" ]; then
    echo "$f  $(stat -c%s "$f") байт  md5=$(md5sum "$f" | cut -d' ' -f1)"
  else
    echo "$f  ОТСУТСТВУЕТ"
  fi
done
echo
echo "=== иконки Тинга в проде: stroke или solid? ==="
if [ -f public/assets/js/ting_icon_paths.js ]; then
  echo "ting_icon_paths есть"
else
  echo "ting_icon_paths НЕТ -> используется старый инлайн ting_icons.js"
  grep -c 'stroke=' public/assets/js/ting_icons.js
fi
