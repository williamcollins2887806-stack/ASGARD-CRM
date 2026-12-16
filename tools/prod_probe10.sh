#!/bin/bash
P=/var/www/asgard-crm
L=/tmp/asgard_72h.log
echo "=== 1. entry /m: реальный вызов install-функции (ce() или i()) ==="
grep -o ".\{80\}ce(\`m\`).\{80\}" $P/public/m/assets/index-C7Y7Jeei.js | head -2
grep -o "installGlobal\|__asgardClientErrorsInstalled" $P/public/m/assets/index-C7Y7Jeei.js | head -3
echo
echo "=== 2. director-analytics overview apps — что это ==="
grep -rn "overview apps" $P/src/ | head -5
echo "--- строки лога ---"
grep -n "overview apps" $L | head -3
echo
echo "=== 3. duplicate key value violates unique constraint — какие ==="
grep -o 'duplicate key value violates unique constraint[^"]*' $L | sort | uniq -c | sort -rn | head -10
grep -n 'duplicate key value' $L | head -3
echo
echo "=== 4. 400/410 thing leave+token: тела запросов рядом ==="
grep -n "thing/public/.*leave\|thing/rooms/.*token" $L | head -6
echo
echo "=== 5. 404 outcome-match-queue: времена ==="
grep -n "outcome-match-queue" $L | head -4
echo
echo "=== 6. 403 /api/data/estimates — пользователь/время ==="
grep -n "api/data/estimates" $L | head -5
echo
echo "=== 7. 401 field — времена ==="
grep -n "api/field/worker/me\|api/field/worker/active-project\|api/field/academy/updates\|api/field/gamification/leaderboard" $L | grep -i "statusCode\":401\|401" | head -6
echo
echo "=== 8. 403 office-attendance/day ==="
grep -n "office-attendance/day" $L | head -4
echo
echo "=== 9. call-analyzer: ретраи/лимит токенов ==="
sed -n '60,120p' $P/src/services/call-analyzer.js
