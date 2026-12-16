#!/bin/bash
P=/var/www/asgard-crm
L=/tmp/asgard_72h.log
echo "=== 1. кто сегодня зовёт outcome-match-queue (user/ip/UA) ==="
grep -n "outcome-match-queue" $L | tail -3 | cut -c1-260
echo "--- по IP ---"
grep "outcome-match-queue" $L | grep -o '"remoteAddress":"[^"]*"' | sort | uniq -c
echo "--- кто на фронте ---"
grep -rln "outcome-match-queue" $P/public/assets/js/ $P/public/v2/assets/ 2>/dev/null | head -5
echo
echo "=== 2. db.js: сохраняется ли code/status в ошибке apiFetch ==="
sed -n '55,105p' $P/public/assets/js/db.js
echo
echo "=== 3. office_schedule: как получает код (409) ==="
grep -n "office_not_confirmed" -B 8 -A 3 $P/public/assets/js/office_schedule.js | head -30
echo
echo "=== 4. v2: finalize из dv достижим? (nextStage logic) ==="
sed -n '685,700p' $P/public/assets/js/mimir_stages_ui.js
sed -n '1415,1445p' $P/public/assets/js/mimir_stages_ui.js
echo
echo "=== 5. rp_review_modal: закрытие анализа — какой API ==="
grep -n "saveRpReview" -A 12 $P/public/assets/js/rp_review_modal.js | sed -n '1,25p'
