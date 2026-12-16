#!/bin/bash
P=/var/www/asgard-crm
echo "=== A. sw.js: precache/manifest список ==="
grep -n "PRECACHE\|CACHE_NAME\|addAll\|\.js'" $P/public/sw.js | head -20
echo "--- начало файла ---"
sed -n '1,60p' $P/public/sw.js
echo
echo "=== B. mtime критичных файлов ==="
ls -la --time-style=+%F_%T $P/src/services/mimir-tender-stages.js $P/public/assets/js/registry_tab.js $P/public/assets/js/office_schedule.js $P/public/assets/js/db.js
echo
echo "=== C. ting_page: вызов leave ==="
grep -n "/leave" -B 4 -A 8 $P/public/assets/js/ting_page.js | head -40
echo
echo "=== D. ting-guest (публичный) leave ==="
grep -rn "join_token" $P/public/ting/*.js $P/public/ting-tv/*.js 2>/dev/null | head -10
ls $P/public/ting $P/public/ting-tv 2>/dev/null | head
echo
echo "=== E. filmstrip/чужие ошибки 72ч: повтор 'require is not defined' после 12.11 21:43? ==="
grep -c "require is not defined" /tmp/asgard_72h.log
grep "require is not defined" /tmp/asgard_72h.log | tail -2 | cut -c1-15
