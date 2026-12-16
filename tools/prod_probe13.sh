#!/bin/bash
L=/tmp/asgard_72h.log
P=/var/www/asgard-crm
echo "=== все director-analytics ошибки: время + pid + строка ==="
grep "director-analytics overview apps" $L | sed -E 's/^(.{15}).*"(pid":[0-9]+).*position":"([0-9]+)".*at Object.<anonymous> \(([^)]*)\).*/\1 \2 pos=\3 \4/' 
echo
echo "=== pid -> первый старт (из лога) ==="
for p in 2803580 2868758 2898345 2938738 2943002 3454296 3636561; do
  first=$(grep -m1 "node\[$p\]" $L | cut -c1-15)
  echo "  pid=$p first_seen=$first"
done
echo
echo "=== когда правился director-analytics.js ==="
ls -la --time-style=full-iso $P/src/routes/director-analytics.js
echo
echo "=== 21 запись: только даты ==="
grep "director-analytics overview apps" $L | cut -c1-15 | sort | uniq -c
