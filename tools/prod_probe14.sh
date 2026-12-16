#!/bin/bash
P=/var/www/asgard-crm/src/routes/director-analytics.js
echo "=== прод 636..660 (строка ошибки 644) ==="
sed -n '636,662p' $P
echo
echo "=== прод 570..585 (строка ошибки 578) ==="
sed -n '570,585p' $P
echo
echo "=== все .catch(() => ({ на этом файле с номерами ==="
grep -n "\.catch(() => ({" $P
echo
echo "=== ищем db.query(...) с \`\` и без второго аргумента: строка, где после \` идёт ) ==="
grep -n '`, *[a-zA-Z]*\.params);' $P | head -40
echo
echo "=== период-параметры: все periodSql вызовы ==="
grep -n "periodSql(" $P
