#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. tkp_quick: структура блоков вокруг passportEnriched (1085..1115) ==="
awk 'NR>=1085 && NR<=1115 {printf "%d: %s\n", NR, $0}' $P/src/routes/tkp_quick.js | grep -n "{" | head -5
awk 'NR>=1085 && NR<=1115 {printf "%4d| %s\n", NR, $0}' $P/src/routes/tkp_quick.js | sed -n '1,31p'
echo
echo "=== 2. tkp_quick: контекст 1400..1430 (отступы) ==="
awk 'NR>=1396 && NR<=1432 {printf "%4d| %s\n", NR, $0}' $P/src/routes/tkp_quick.js
echo
echo "=== 3. finalize: разрешён ли из dv (прод) ==="
grep -n "stage: 'done'" -B 25 $P/src/routes/tkp_quick.js | sed -n '1,40p'
echo
echo "=== 4. фронт: где вызывается stage/finalize ==="
grep -rn "stage/finalize" $P/public/assets/js/*.js | head -5
echo
echo "=== 5. mimir FORWARD (прод) ==="
grep -n "const FORWARD" -A 20 $P/src/services/mimir-tender-stages.js
