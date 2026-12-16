#!/bin/bash
echo "=== загруженные файлы ==="
ls -la /tmp/MAIN_index.html /tmp/MAIN_sw.js 2>/dev/null
echo
echo "=== версии внутри ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" /tmp/MAIN_index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" /tmp/MAIN_sw.js | head -1
echo
echo "=== ?v= значения ==="
grep -o "?v=[0-9.]*" /tmp/MAIN_index.html | sort -u
echo
echo "=== размеры (основная оболочка должна быть ~45 КБ, не ~23) ==="
stat -c "%s %n" /tmp/MAIN_index.html /tmp/MAIN_sw.js
echo
echo "=== критичные теги: по 1 разу ==="
for t in billing nd-permits doc-hub warehouse-map brigade-cart cr-checkbox; do
  printf "  %-16s %s\n" "$t" "$(grep -c "$t" /tmp/MAIN_index.html)"
done
