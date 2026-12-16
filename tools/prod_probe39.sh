#!/bin/bash
E=/var/www/asgard-crm/public/m/assets/index-C7Y7Jeei.js
echo "=== 1. размер ==="
wc -c "$E"
echo
echo "=== 2. как строятся пути динамических импортов ==="
grep -o 'new URL([^)]\{0,90\}' "$E" | head -5
echo "--- __vite__mapDeps ---"
grep -o 'const __vite__mapDeps=[^;]\{0,120\}' "$E" | head -2
echo "--- .mjs / assets base ---"
grep -o '"./assets/[^"]\{0,40\}' "$E" | head -5
grep -o 'assets/' "$E" | wc -l
echo
echo "=== 3. сам чанк: первые 200 символов ==="
head -c 200 /var/www/asgard-crm/public/m/assets/FieldPinSetup-D-2d2iSZ.js
echo
echo
echo "=== 4. ищем шаблон построения URL чанка ==="
grep -o '.\{60\}\.js`.\{60\}' "$E" | head -5
grep -o '.\{40\}import(`.\{60\}' "$E" | head -5
echo
echo "=== 5. версия бандла vs index.html ==="
grep -o 'assets/index-[A-Za-z0-9_-]*\.js' /var/www/asgard-crm/public/m/index.html | head -2
ls -la --time-style=+%F_%T /var/www/asgard-crm/public/m/index.html
