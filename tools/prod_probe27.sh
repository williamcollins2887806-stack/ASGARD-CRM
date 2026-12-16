#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. SPA fallback для /m/field/* ? ==="
for u in /m/ /m/field /m/field/pin-entry /m/home; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  ct=$(curl -s -D - -o /dev/null "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru" | grep -i "content-type" | head -1 | tr -d '\r')
  echo "  $u -> $code | $ct"
done
echo
echo "=== 2. что отдаётся на /m/field/pin-entry: html и какой entry ==="
curl -s "http://127.0.0.1:3000/m/field/pin-entry" -H "Host: asgard-crm.ru" | grep -o 'src="[^"]*"' | head -5
echo
echo "=== 3. entry-чанк: как резолвятся пути (import.meta.url / base) ==="
grep -o "import\.meta\.url" $P/public/m/assets/*.js 2>/dev/null | head -5
grep -o "document\.baseURI\|new URL([^)]*import\.meta" $P/public/m/assets/index-C7Y7Jeei.js | head -3
echo
echo "=== 4. mimir: что делает finalize (dv->done) ==="
grep -n "stage/finalize" -B 12 -A 25 $P/src/routes/tkp_quick.js | head -60
echo
echo "=== 5. tkp_quick: функция, где passportEnriched 1108 и 1425 ==="
awk 'NR>=1090 && NR<=1112' $P/src/routes/tkp_quick.js
echo "--- ... ---"
awk 'NR>=1415 && NR<=1430' $P/src/routes/tkp_quick.js
echo
echo "=== 6. call-analyzer: maxTokens / обрезка ответа ==="
grep -n "max_tokens\|maxTokens\|maxOutput" $P/src/services/call-analyzer.js | head -10
grep -n "_repairTruncatedJson" $P/src/services/call-analyzer.js | head -3
