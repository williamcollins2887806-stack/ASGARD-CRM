#!/bin/bash
P=/var/www/asgard-crm/src/routes/director-analytics.js
echo "=== все db.query + закрывающая скобка параметров (вокруг NOT_JUNK) ==="
awk 'NR>=500 && NR<=600' $P | grep -n "db.query\|aPer\|params\|ANY(\$1" 
echo
echo "=== 515..560 ==="
sed -n '515,560p' $P
echo
echo "=== 860..880 ==="
sed -n '860,880p' $P
echo
echo "=== 945..975 ==="
sed -n '945,975p' $P
