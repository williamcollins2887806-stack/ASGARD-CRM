#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== director-analytics: времена падений ==="
grep "director-analytics overview apps" "$L" | cut -c1-15 | sort | uniq -c
echo
echo "  ДЕПЛОЙ 20.28.565 был: 13.11 23:53 (рестарт бэкенда)"
echo "  ==> падения ПОСЛЕ 23:53:"
grep "director-analytics overview apps" "$L" | awk '$3 > "23:53:00" || $2 == "14"' | cut -c1-15
echo
echo "=== точная строка кода, где падает ==="
grep "director-analytics overview apps" "$L" | grep -o "director-analytics.js:[0-9]*:[0-9]*" | sort | uniq -c
echo
echo "=== outcome-match-queue: статусы и времена ==="
grep "outcome-match-queue" "$L" | grep -o '"statusCode":[0-9]*' | sort | uniq -c
echo "  первое: "; grep "outcome-match-queue" "$L" | head -1 | cut -c1-15
echo "  последнее:"; grep "outcome-match-queue" "$L" | tail -1 | cut -c1-15
echo
echo "=== 429 /api/client-errors: кто и когда ==="
grep "429" "$L" | grep "client-errors" | cut -c1-15 | sort | uniq -c | head
echo
echo "=== 409 personal-kanban transition ==="
grep "personal-kanban/cards/.*transition" "$L" | grep -o '"statusCode":[0-9]*' | sort | uniq -c
grep "personal-kanban/cards/.*transition" "$L" | head -2 | cut -c1-200
echo
echo "=== 415 thing client-log ==="
grep "thing/public/.*client-log" "$L" | grep -c "415"
echo
echo "=== 401 field / sse ==="
grep '"statusCode":401' "$L" | grep -o '"url":"[^"]*"' | sort | uniq -c | head -8
