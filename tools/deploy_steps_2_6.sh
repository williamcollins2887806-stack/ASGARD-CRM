#!/usr/bin/env bash
# Деплой всех правок шагов 2-6 на прод + синтаксическая проверка.
set -uo pipefail
cd /var/www/asgard-crm

for f in visit-plan excel-structure mimir-tender-stages work-norms mimir-tender-stages-ai; do
  cp "/tmp/$f.js" "src/services/$f.js"
  if node --check "src/services/$f.js"; then
    echo "OK check $f"
  else
    echo "FAIL check $f"
    exit 1
  fi
done

echo "--- маркеры:"
echo "normalizeLengthM: $(grep -c 'normalizeLengthM' src/services/mimir-tender-stages.js)"
echo "portion_shrinks:  $(grep -c 'portion_shrinks' src/services/mimir-tender-stages-ai.js)"
echo "isAreaUnit:       $(grep -c 'isAreaUnit' src/services/work-norms.js)"
echo "NUMERIC_FIELDS:   $(grep -c 'NUMERIC_FIELDS' src/services/excel-structure.js)"
echo "tripCount visits: $(grep -c 'Math.max(1, visits.length)' src/services/visit-plan.js)"

echo "--- перезапуск:"
systemctl restart asgard-crm
sleep 3
systemctl is-active asgard-crm
for i in 1 2 3 4 5 6; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true)
  echo "try_$i=$code"
  [ "$code" = "200" ] && break
  sleep 2
done
