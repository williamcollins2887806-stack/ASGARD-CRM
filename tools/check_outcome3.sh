#!/bin/bash
echo "=== 1. что отдаёт роут СЕЙЧАС (без токена) ==="
curl -s -k -D /tmp/h1.txt -o /tmp/b1.txt "https://asgard-crm.ru/api/tenders/registry/outcome-match-queue" --resolve "asgard-crm.ru:443:127.0.0.1"
head -1 /tmp/h1.txt
grep -i "content-type" /tmp/h1.txt
echo "  тело (первые 120): $(head -c 120 /tmp/b1.txt)"
echo
echo "=== 2. с невалидным токеном ==="
curl -s -k -o /tmp/b2.txt -w "  HTTP %{http_code}\n" "https://asgard-crm.ru/api/tenders/registry/outcome-match-queue" -H "Authorization: Bearer not.a.real.token" --resolve "asgard-crm.ru:443:127.0.0.1"
echo "  тело: $(head -c 150 /tmp/b2.txt)"
echo
echo "=== 3. несуществующий путь для контраста ==="
curl -s -k -o /tmp/b3.txt -w "  HTTP %{http_code}\n" "https://asgard-crm.ru/api/tenders/registry/definitely-not-a-route" --resolve "asgard-crm.ru:443:127.0.0.1"
echo "  тело: $(head -c 150 /tmp/b3.txt)"
echo
echo "=== 4. роут есть в файле? ==="
grep -c "outcome-match-queue" /var/www/asgard-crm/src/routes/tenders-registry.js
echo
echo "=== 5. Fastify: catch-all для /api ==="
grep -n "setNotFoundHandler\|notFound" /var/www/asgard-crm/src/index.js | head -5
