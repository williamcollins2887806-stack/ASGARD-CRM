#!/bin/bash
E=/var/www/asgard-crm/public/m/assets/index-C7Y7Jeei.js
echo "=== контекст new URL (preload helper) ==="
grep -o '.\{300\}new URL(t.\{200\}' "$E" | head -2
echo
echo "=== определение I (preload) ==="
grep -o '.\{200\}let I=.\{300\}' "$E" | head -2
echo "=== альтернатива: __vitePreload ==="
grep -o '__vitePreload' "$E" | head -3
echo
echo "=== document.getElementsByTagName(\"link\") присутствует? ==="
grep -o 'modulepreload' "$E" | head -3
echo
echo "=== что именно передаётся как importerUrl ==="
grep -o '.\{80\}import\.meta\.url.\{120\}' "$E" | head -3
echo
echo "=== dist: собранный index и его чанк ==="
ls /var/www/asgard-crm/public/mobile-app/dist/assets/index-*.js 2>/dev/null | tail -3
echo "=== в dist-чанке тот же шаблон? ==="
for f in /var/www/asgard-crm/public/mobile-app/dist/assets/index-*.js; do
  echo "--- $f"
  grep -o '.\{120\}new URL(t.\{80\}' "$f" | head -1
done
