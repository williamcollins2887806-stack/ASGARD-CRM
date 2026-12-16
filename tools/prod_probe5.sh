#!/bin/bash
P=/var/www/asgard-crm
echo "=== payment-invoices require prod ==="
grep -n "invoice-items-check" $P/src/routes/payment-invoices.js
echo "=== ting_page: есть ли undefined participant ==="
grep -n "onLocalTrackPublished" $P/public/assets/js/ting_page.js
sed -n '3370,3395p' $P/public/assets/js/ting_page.js
echo "=== obs-letter-modal bind: applySplit в bind? ==="
sed -n '1400,1415p' $P/public/assets/js/obs-letter-modal.js
echo "=== v2 bundle: client-errors ==="
grep -rl "client-errors" $P/public/v2/assets/*.js 2>/dev/null | head -3
echo "=== /m bundle: client-errors + installGlobal ==="
grep -rl "client-errors" $P/public/m/assets/index-*.js 2>/dev/null | head -3
grep -o "installGlobalErrorListeners" $P/public/m/assets/*.js 2>/dev/null | head -3
echo "=== mtime telephony ==="
ls -la $P/src/routes/telephony.js $P/src/routes/tkp.js $P/src/routes/tkp_quick.js $P/src/services/obs-letter-registry.js
echo "=== registry_tab: outcome queue включён? ==="
grep -n "regOutcomeQueueToggle\|outcomeQueueItems\s*=" $P/public/assets/js/registry_tab.js | head -5
echo "=== есть ли роут outcome-match на проде ==="
grep -rn "outcome-match" $P/src/ | head -3
echo "=== warehouse: AsgardUI определён где ==="
grep -rn "window.AsgardUI\s*=" $P/public/assets/js/ui.js $P/public/assets/js/*.js 2>/dev/null | head -5
