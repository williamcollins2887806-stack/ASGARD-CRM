#!/bin/bash
P=/var/www/asgard-crm
echo "=== asgard_smeta.js: есть ли require (v556) ==="
grep -n "require(" $P/public/assets/js/asgard_smeta.js | head -5
sed -n '712,722p' $P/public/assets/js/asgard_smeta.js
echo "=== obs-letter-modal: applySplit/state в bind ==="
grep -n "applySplit(state.splitPct)\|state.splitPct" $P/public/assets/js/obs-letter-modal.js | head -10
sed -n '770,790p' $P/public/assets/js/obs-letter-modal.js
echo "=== ting_page: onLocalTrackPublished ==="
grep -n "onLocalTrackPublished" -A 22 $P/public/assets/js/ting_page.js | head -60
echo "=== MobileErrorBoundary смонтирован? ==="
grep -rn "MobileErrorBoundary" $P/public/mobile-app/src/ 2>/dev/null | head -5
grep -rl "client-errors" $P/public/m/assets/*.js 2>/dev/null | head -5
echo "=== мобильный бандл: ищем endpoint ==="
grep -c "client-errors" $P/public/m/assets/*.js 2>/dev/null | grep -v ":0" | head -5
echo "=== /m/index.html ссылка на бандл ==="
ls -la $P/public/m/ | head -20
echo "=== git HEAD прода ==="
cd $P && git rev-parse HEAD 2>&1 | head -2
echo "=== mtime файлов ==="
ls -la $P/public/assets/js/asgard_smeta.js $P/public/assets/js/ting_page.js $P/public/assets/js/obs-letter-modal.js $P/public/assets/js/warehouse-v2-equipment.js
