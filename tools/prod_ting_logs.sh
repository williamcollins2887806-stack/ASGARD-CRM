#!/bin/bash
# Живые логи ТВ-клиента из journald за последние 30 минут
echo "=== TING-DIAG за 30 минут ==="
journalctl -u asgard-crm --since "30 min ago" --no-pager 2>/dev/null | grep -i "TING-DIAG" | tail -60

echo
echo "=== ошибки комнаты 900573 / 900753 ==="
journalctl -u asgard-crm --since "2 hours ago" --no-pager 2>/dev/null | grep -iE "900573|900753|900 753|900 573" | tail -40
