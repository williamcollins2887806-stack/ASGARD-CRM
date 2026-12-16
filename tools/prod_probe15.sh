#!/bin/bash
P=/var/www/asgard-crm/src/routes/director-analytics.js
echo "=== prod: все aP5 / aP2 / aP4 / aPer ==="
grep -n "aP5\|aPer2\|aPer4\|aP2 =\|aP4 =" $P
echo
echo "=== prod: строка 644 дословно ==="
sed -n '644p' $P
echo "=== prod: строка 625 дословно ==="
sed -n '625p' $P
echo "=== prod: строка 578 дословно ==="
sed -n '578p' $P
echo
echo "=== все места, где .params берётся от голого массива (aP/aP5) ==="
grep -n "= \[.*\];" $P | head -20
echo
echo "=== проверка: aP5.params на проде ==="
grep -n "aP5.params" $P
