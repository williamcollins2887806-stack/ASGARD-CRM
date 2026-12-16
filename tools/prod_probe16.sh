#!/bin/bash
echo "=== 1. nginx логи есть? ==="
ls -la /var/log/nginx/ 2>/dev/null | head -20
echo
echo "=== 2. 5xx в nginx за 72ч (access) ==="
for f in /var/log/nginx/access.log /var/log/nginx/*access*.log; do
  [ -f "$f" ] || continue
  echo "--- $f"
  awk '{print $9}' "$f" 2>/dev/null | sort | uniq -c | sort -rn | head -8
done
echo
echo "=== 3. nginx error.log за 72ч: типы ==="
if [ -f /var/log/nginx/error.log ]; then
  tail -n 400 /var/log/nginx/error.log | sed -E 's/^[0-9\/: ]+//' | cut -c1-120 | sort | uniq -c | sort -rn | head -15
fi
echo
echo "=== 4. /m/ и /api/field в nginx: статусы ==="
grep -h " /m/\| /api/field/\| /api/thing/" /var/log/nginx/access.log 2>/dev/null | awk '{print $9}' | sort | uniq -c | sort -rn | head -10
echo
echo "=== 5. outcome-match-queue: все времена ==="
grep "outcome-match-queue" /tmp/asgard_72h.log | cut -c1-15
echo
echo "=== 6. tenderguru_settings.js: защита AsgardUI ==="
head -20 /var/www/asgard-crm/public/assets/js/tenderguru_settings.js
echo
echo "=== 7. db.js: сохраняется ли err.code ==="
grep -n "err.code\|throw new Error(err.error" /var/www/asgard-crm/public/assets/js/db.js | head -10
echo
echo "=== 8. guest-token: upsert или insert ==="
grep -n "guest-token" -A 30 /var/www/asgard-crm/src/routes/thing.js | grep -n "INSERT INTO thing_participants\|ON CONFLICT" | head -10
echo
echo "=== 9. 401 field / 403 attendance: повторяются после 12.11? ==="
grep -c "api/field/.*401" /tmp/asgard_72h.log 2>/dev/null
grep "office-attendance/day" /tmp/asgard_72h.log | cut -c1-15
