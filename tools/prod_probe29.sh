#!/bin/bash
P=/var/www/asgard-crm
echo "=== 1. isAnalysisStage (прод) ==="
grep -n "ANALYSIS_STAGES\|function isAnalysisStage" -A 8 $P/src/services/mimir-tender-stages.js | head -20
echo
echo "=== 2. фронт: кто зовёт stage/finalize и кнопка закрытия ==="
grep -rn "stage/finalize" $P/public/ --include=*.js --include=*.jsx 2>/dev/null | grep -v "\.deploy" | head -10
echo
echo "=== 3. кнопка 'Закрыть анализ' — условия видимости ==="
grep -rn "Закрыть анализ\|закрыть анализ" $P/public/assets/js/*.js $P/public/desktop-v2-src/src/**/*.jsx 2>/dev/null | head -10
echo
echo "=== 4. mimir finalize в v2-исходнике (прод-билд) ==="
grep -rln "finalize" $P/public/desktop-v2-src/src/ 2>/dev/null | head -10
echo
echo "=== 5. Была ли ошибка finalize после 12.11 21:43? ==="
grep -c "stage/finalize failed" /tmp/asgard_72h.log
grep "stage/finalize failed" /tmp/asgard_72h.log | cut -c1-15
echo
echo "=== 6. Была ли ошибка json parse после релиза 12.11 21:43? ==="
grep "AI JSON parse failed" /tmp/asgard_72h.log | cut -c1-15 | tail -5
echo
echo "=== 7. 4xx после 13.11 00:00 по путям (Fastify) ==="
awk '$0 ~ /^Nov 13/ && /"statusCode":4/' /tmp/asgard_72h.log | grep -o '"url":"[^"]*"' | sort | uniq -c | sort -rn | head -15
