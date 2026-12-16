#!/bin/bash
P=/var/www/asgard-crm
F=$P/public/assets/js/personal_kanban.js
echo "=== 1. версия файла на проде ==="
ls -la --time-style=+%F_%T "$F"
grep -o 'personal_kanban.js?v=[0-9.]*' $P/public/index.html | head -1
echo
echo "=== 2. _PK3_ICO на проде: объявление и использования ==="
grep -n "_PK3_ICO" "$F" | head -12
echo
echo "=== 3. границы IIFE на проде ==="
grep -n "^window.AsgardPersonalKanbanV3 = (function" "$F"
grep -n "^})();" "$F" | head -5
grep -n "^window.AsgardPKv3Modals = (function" "$F"
echo
echo "=== 4. строка падения из лога (8627 в версии 560) ==="
sed -n '8627p' "$F" 2>/dev/null | cut -c1-150
echo
echo "=== 5. есть ли файл в списке критичных тегов index.html ==="
grep -c "personal_kanban.js" $P/public/index.html
