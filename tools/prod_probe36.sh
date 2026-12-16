#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. единство версии: все ?v= в index.html ==="
grep -o '?v=[0-9.]*' $P/public/index.html | sort | uniq -c
echo
echo "=== 2. index vs sw версия ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" $P/public/index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" $P/public/sw.js | head -1
echo
echo "=== 3. критичные теги: billing/nd-permits/doc-hub/warehouse-map/brigade-cart/cr-checkbox по 1 разу ==="
for t in billing nd-permits doc-hub warehouse-map brigade-cart cr-checkbox; do
  n=$(grep -c "$t" $P/public/index.html)
  echo "  $t: $n"
done
echo
echo "=== 4. сервис очереди: где регистрируется роут (если есть) ==="
grep -rn "tender-outcome-enrich" $P/src/ | head -10
echo
echo "=== 5. экспорты сервиса ==="
grep -n "module.exports" -A 12 $P/src/services/tender-outcome-enrich.js | head -15
echo
echo "=== 6. версия 559 в кэше браузера опасна? rp_review_modal изменился ==="
grep -o 'assets/js/rp_review_modal.js?v=[0-9.]*' $P/public/index.html | head -2
echo
echo "=== 7. shell_guard на проде ==="
cd $P && python3 tools/shell_guard.py --expect-version 20.28.559 2>&1 | tail -25
