#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. кто вызывает finalize на фронте (поиск по бандлам и assets) ==="
grep -rn "stage/finalize" $P/public/assets/js/*.js 2>/dev/null | head -10
grep -rln "stage/finalize" $P/public/v2/assets/*.js 2>/dev/null | head -3
echo
echo "=== 2. в v2-исходнике ==="
grep -rn "stage/finalize" $P/public/desktop-v2-src/src/ 2>/dev/null | head -10
echo
echo "=== 3. mimir_stages_ui: где finalize/закрытие и проверка этапа ==="
grep -n "finalize\|decision'" $P/public/assets/js/mimir_stages_ui.js | head -15
echo
echo "=== 4. canTransition('dv','done') — прогон прод-кода ==="
cd $P && node -e "
const s = require('./src/services/mimir-tender-stages.js');
for (const [a,b] of [['dv','done'],['tech','done'],['decision','done'],['intake','done'],['done','dv'],['calc_plan','done']]) {
  console.log(a, '->', b, ':', typeof s.canTransition === 'function' ? s.canTransition(a,b) : 'n/a');
}
console.log('экспорты:', Object.keys(s).join(', '));
" 2>&1 | tail -12
echo
echo "=== 5. tkp_quick finalize: что требует перед stage='done' ==="
grep -n "require_complete\|checklist\|positions.length" $P/src/routes/tkp_quick.js | sed -n '1,20p'
