#!/bin/bash
echo "=== циклы rewrite ПОСЛЕ фикса (после 23:59) ==="
grep "redirection cycle" /var/log/nginx/error.log 2>/dev/null | awk '{print $1" "$2}' | tail -3
echo -n "  всего циклов за последний час: "
grep "redirection cycle" /var/log/nginx/error.log 2>/dev/null | wc -l
echo
echo "=== 404 на /m/ в access.log ==="
grep " 404 " /var/log/nginx/access.log 2>/dev/null | grep -c "/m/" || echo 0
echo
echo "=== ошибки приложения (level 50) за 20 мин ==="
journalctl -u asgard-crm --since "20 minutes ago" --no-pager 2>/dev/null | grep '"level":50' | tail -5
echo -n "  count: "
journalctl -u asgard-crm --since "20 minutes ago" --no-pager 2>/dev/null | grep -c '"level":50' || echo 0
echo
echo "=== 5xx за 20 мин (по путям) ==="
journalctl -u asgard-crm --since "20 minutes ago" --no-pager 2>/dev/null | grep '"statusCode":5' | grep -o '"url":"[^"]*"' | sort | uniq -c | head -5 || echo "  нет"
echo
echo "=== последняя проверка: dbl-путь отдаёт файл, а не 404 ==="
curl -s -k -o /dev/null -w "  HTTP %{http_code}, size=%{size_download}\n" "https://asgard-crm.ru/m/assets/assets/vendor-react-ClAD8ofx.js" --resolve "asgard-crm.ru:443:127.0.0.1"
