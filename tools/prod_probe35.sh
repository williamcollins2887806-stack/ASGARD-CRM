#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. HEAD прода сейчас ==="
cd $P && git rev-parse HEAD 2>/dev/null; git log --oneline -1 2>/dev/null
echo
echo "=== 2. .last-verified ==="
cat $P/tests/reports/.last-verified 2>/dev/null
echo
echo "=== 3. что менялось сегодня (mtime > 14:00) ==="
find $P/public $P/src -newermt "2026-11-13 14:00" -type f 2>/dev/null | head -30
echo "--- всего ---"
find $P/public $P/src -newermt "2026-11-13 14:00" -type f 2>/dev/null | wc -l
echo
echo "=== 4. сервис: перезапускался? ==="
systemctl show asgard-crm -p ActiveEnterTimestamp -p NRestarts
echo
echo "=== 5. версия в отдаваемом index.html ==="
curl -s http://127.0.0.1:3000/ -H "Host: asgard-crm.ru" | grep -o "ASGARD_SHELL_VERSION = '[^']*'" | head -1
echo
echo "=== 6. источник правды: кто деплоил (последние записи) ==="
ls -la --time-style=+%F_%T $P/.deploy 2>/dev/null | tail -5
echo
echo "=== 7. ошибки за последний час ==="
journalctl -u asgard-crm --since "1 hour ago" --no-pager | grep -c '"level":50'
journalctl -u asgard-crm --since "1 hour ago" --no-pager | grep '"level":50' | tail -5 | cut -c1-200
