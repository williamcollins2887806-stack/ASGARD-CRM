#!/bin/bash
cd /var/www/asgard-crm || exit 1
echo "=== версии в файлах на проде ==="
for f in public/index.html public/sw.js public/h/index.html public/h/sw.js \
         public/ting/index.html public/ting-tv/index.html \
         public/assets/js/ting_icons.js public/assets/js/ting_page.js \
         public/assets/css/ting.css public/assets/css/ting-tv.css; do
  printf '%-40s ' "$f"
  grep -oE '20\.28\.[0-9]+' "$f" 2>/dev/null | sort -u | tr '\n' ' '
  echo
done

echo
echo "=== ссылается ли прод-ting/index.html на ting_icon_paths ==="
grep -c 'ting_icon_paths' public/ting/index.html 2>/dev/null
grep -c 'ting_icon_paths' public/ting-tv/index.html 2>/dev/null

echo
echo "=== есть ли ссылка на отсутствующий файл в любом html ==="
for f in public/index.html public/h/index.html public/ting/index.html public/ting-tv/index.html; do
  n=$(grep -c 'ting_icon_paths' "$f" 2>/dev/null)
  printf '%-32s ссылок на ting_icon_paths: %s\n' "$f" "$n"
done
