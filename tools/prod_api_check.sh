#!/bin/bash
# Живые эндпоинты: 401 = роут есть, 404 = роута нет
for ep in /api/meetings /api/calendar /api/protocols /api/protocols/templates /api/thing/rooms; do
  code=$(curl -sk -o /dev/null -w '%{http_code}' "https://asgard-crm.ru$ep")
  printf '%-28s %s\n' "$ep" "$code"
done
