#!/bin/bash
P=/var/www/asgard-crm
cd "$P"
echo "=== 1. Роут очереди зарегистрирован? (без токена ждём 401, НЕ 404) ==="
for u in \
  "/api/tenders/registry/outcome-match-queue" \
  "/api/tenders/registry/outcome-match-queue/1/accept" \
  "/api/tenders/registry/outcome-match-queue/1/reject"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  $u"
done
echo
echo "  (404 = роута нет, 401/403 = роут есть, но нужен вход — это правильно)"
echo
echo "=== 2. Обзор директора: запрос без параметров не должен давать 500 ==="
code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/director-analytics/overview?period=month" -H "Host: asgard-crm.ru")
echo "  overview: HTTP $code (401 = нужен вход, 500 = сломан)"
echo
echo "=== 3. Field academy quiz (без токена 401) ==="
code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/field/academy/lessons/159/quiz" -H "Host: asgard-crm.ru")
echo "  quiz: HTTP $code"
echo
echo "=== 4. Ошибки 4xx/5xx за 5 минут по новым путям ==="
journalctl -u asgard-crm --since "5 minutes ago" --no-pager 2>/dev/null | grep -E "outcome-match|director-analytics|field/academy" | grep -c '"statusCode":5' || echo "  500-х нет"
echo
echo "=== 5. level:50 за 5 минут ==="
journalctl -u asgard-crm --since "5 minutes ago" --no-pager 2>/dev/null | grep '"level":50' | tail -3
