#!/bin/bash
echo "=== POST-роуты (правильный метод) ==="
for u in \
  "/api/tenders/registry/outcome-match-queue/1/accept" \
  "/api/tenders/registry/outcome-match-queue/1/reject"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru" -H "Content-Type: application/json" -d '{"candidate_id":"c1"}')
  echo "  $code  POST $u"
done
echo
echo "  (401 = роут зарегистрирован и требует вход; 404 = роута нет)"
echo
echo "=== GET на те же пути — для контраста (ожидаем 404) ==="
for u in \
  "/api/tenders/registry/outcome-match-queue/1/accept"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  GET $u"
done
