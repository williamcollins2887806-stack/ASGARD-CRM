#!/bin/bash
P=/var/www/asgard-crm
echo "=== A. ui.js: есть ли showModal ==="
grep -n "showModal" $P/public/assets/js/ui.js | head -5
echo "--- какие ключи экспортируются из AsgardUI ---"
sed -n '1,40p' $P/public/assets/js/ui.js | grep -n "return {" -A 12
echo
echo "=== B. /m: POST client-errors в nginx access (72ч) ==="
grep -c "POST /api/client-errors" /var/log/nginx/access.log.1 /var/log/nginx/access.log 2>/dev/null
echo "--- из них от mobile UA ---"
grep "POST /api/client-errors" /var/log/nginx/access.log.1 2>/dev/null | grep -c "Mobile"
echo
echo "=== C. calc-v2: откуда читает work_norm_globals ==="
grep -rn "work_norm_globals неполные" -B 15 $P/src/ | head -40
echo
echo "=== D. estimates: почему 403 ==="
grep -n "'estimates'" -B 5 -A 5 $P/src/routes/data.js | head -40
echo
echo "=== E. office-attendance/day: где 403 ==="
sed -n '155,230p' $P/src/routes/office-attendance.js | grep -n "code(403)" -B 6
echo
echo "=== F. tkp_quick: границы функции вокруг passportEnriched ==="
awk 'NR>=1050 && NR<=1135' $P/src/routes/tkp_quick.js | grep -n "async\|function\|=> {"
echo
echo "=== G. mimir FORWARD: есть ли dv->done ==="
grep -n "const FORWARD" -A 25 $P/src/services/mimir-tender-stages.js | head -35
