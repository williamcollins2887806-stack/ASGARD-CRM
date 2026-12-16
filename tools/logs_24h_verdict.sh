#!/bin/bash
L=/tmp/asgard_24h.log
P=/var/www/asgard-crm

echo "=================================================="
echo " СВЕРКА: что починили, что осталось"
echo " Окно: последние 24 часа"
echo "=================================================="
echo
echo "Версия прода СЕЙЧАС:"
grep -o "ASGARD_SHELL_VERSION = '[^']*'" $P/public/index.html | head -1
echo
echo "=== A. Починено 13.11 (деплой 23:53) — проверяем по логу ==="
echo
echo "1) director-analytics 42P02 («нет параметра \$1»)"
echo -n "   падений за 24ч: "; grep "director-analytics" "$L" | grep -c "there is no parameter"
echo -n "   последнее: "; grep "director-analytics" "$L" | tail -1 | cut -c1-15
echo -n "   было после рестарта 23:53: "; grep "director-analytics" "$L" | awk '$2>="Nov" && ($3>"23:53:00" || $2=="14")' | wc -l
echo
echo "2) outcome-match-queue 404"
echo -n "   запросов всего: "; grep -c "outcome-match-queue" "$L"
echo -n "   404: "; grep "outcome-match-queue" "$L" | grep -c '"statusCode":404'
echo -n "   200: "; grep "outcome-match-queue" "$L" | grep -c '"statusCode":200'
echo
echo "3) office_not_confirmed (сырое слово пользователю)"
echo -n "   вхождений: "; grep -c "office_not_confirmed" "$L" || echo 0
echo
echo "4) showModal / splitPct / participant / require"
for p in "reading 'showModal'" "splitPct" "participant is not defined" "require is not defined"; do
  echo -n "   $p: "; grep -c "$p" "$L" || echo 0
done
echo
echo "5) quiz «уже пройдено» → 400"
echo -n "   400 на lessons/*/quiz: "; grep "lessons/.*/quiz" "$L" | grep -c '"statusCode":400' || echo 0
echo
echo "=== B. НЕ починено — найдено за последние 24ч ==="
echo
echo "6) _PK3_ICO is not defined (модалка Quick-визарда PK3)"
echo -n "   раз: "; grep -c "_PK3_ICO" "$L"
echo -n "   пользователь: "; grep "_PK3_ICO" "$L" | grep -o '"user_id":[0-9]*' | sort -u | head -3
echo -n "   версия shell в стеке: "; grep "_PK3_ICO" "$L" | grep -o 'v=20\.28\.[0-9]*' | sort -u | head -3
echo -n "   БАГ ЖИВОЙ СЕЙЧАС? (строка в проде): "
if grep -q 'data-act="close" type="button" aria-label="Закрыть">${_PK3_ICO.close}' $P/public/assets/js/personal_kanban.js; then
  echo "ДА — 6 использований вне области видимости"
else
  echo "нет"
fi
echo
echo "7) /api/client-errors 429 — приёмник ошибок переполнен"
echo -n "   429 на client-errors: "; grep "client-errors" "$L" | grep -c '"statusCode":429' || echo 0
echo
echo "8) Мобилка: 1 ошибка"
grep '"source":"m"' "$L" | python3 -c "
import sys, json
for line in sys.stdin:
    i = line.find('{')
    try: d = json.loads(line[i:])
    except Exception: continue
    print('   ', d.get('kind'), '|', d.get('message'), '|', d.get('endpoint'), '| emp', d.get('field_employee_id'), '|', line[:15])
"
echo
echo "9) duplicate key notifications"
echo -n "   раз: "; grep "duplicate key" "$L" | grep -c notifications || echo 0
echo
echo "=== C. 5xx сервера ==="
echo -n "   level:50 всего: "; grep -c '"level":50' "$L"
echo -n "   из них client-error приёмник: "; grep '"level":50' "$L" | grep -c '\[client-error\]'
