#!/bin/bash
P=/var/www/asgard-crm
echo "=== A. tkp_quick.js: passportEnriched (прод) — порядок объявления ==="
grep -n "passportEnriched" $P/src/routes/tkp_quick.js
echo "--- строки 960..1010 ---"
sed -n '960,1012p' $P/src/routes/tkp_quick.js
echo
echo "=== B. tasks: есть ли creator_id / created_by ==="
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F' | ' -c "select column_name from information_schema.columns where table_name='tasks' order by ordinal_position;"
echo
echo "=== C. mimir-tender-stages: допустимые переходы ==="
grep -n "Нельзя перейти" -B 12 -A 6 $P/src/services/mimir-tender-stages.js | head -60
echo
echo "=== D. JobQueue analyze JSON parse ==="
grep -rn "AI JSON parse failed" $P/src/ | head -5
echo
echo "=== E. warehouse-v2-equipment: ensureDeps + modal ==="
grep -n "function ensureDeps" -A 18 $P/public/assets/js/warehouse-v2-equipment.js
echo "--- modal ---"
grep -n "const modal = " -A 6 $P/public/assets/js/warehouse-v2-equipment.js
echo
echo "=== F. ting_page: TrackPublished / participant ==="
grep -n "TrackPublished" $P/public/assets/js/ting_page.js | head -10
echo
echo "=== G. office_schedule: обработка 409 ==="
sed -n '880,915p' $P/public/assets/js/office_schedule.js
echo
echo "=== H. client-errors: сколько POST, статусы ==="
grep -c '"/api/client-errors"' $P/../asgard_72h.log 2>/dev/null || true
