#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== 1. timesheet-month: 502 откуда ==="
grep "timesheet-month" "$L" | grep -o '"statusCode":[0-9]*' | sort | uniq -c
echo "  --- контекст запроса ---"
grep "timesheet-month" "$L" | head -3 | cut -c1-220
echo
echo "=== 2. nginx: 502 на этом пути? ==="
grep "timesheet-month" /var/log/nginx/access.log /var/log/nginx/access.log.1 2>/dev/null | awk '{print $9}' | sort | uniq -c
echo
echo "=== 3. было ли падение сервиса в это время (14:2x)? ==="
grep -E "Nov 14 14:(1[0-9]|2[0-9])" "$L" | grep -E "Stopping|Started|Failed|ECONNREFUSED" | head -8
echo
echo "=== 4. ошибки приложения за 24ч, кроме client-error ==="
grep '"level":50' "$L" | grep -v "client-error" | grep -o '"msg":"[^"]*"' | sort | uniq -c
echo
echo "=== 5. warning: Unsupported Media Type 415 — где ==="
grep "Unsupported Media Type" "$L" | head -3 | cut -c1-250
echo
echo "=== 6. Rate limit 22 — это client-errors приёмник ==="
grep "Rate limit exceeded" "$L" | head -2 | cut -c1-200
echo
echo "=== 7. duplicate key notifications ==="
grep "duplicate key" "$L" | grep -c notifications
grep "duplicate key" "$L" | head -1 | cut -c1-300
