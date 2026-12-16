#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== 1. _PK3_ICO: времена ==="
grep "_PK3_ICO" "$L" | cut -c1-15 | sort | uniq -c
echo
echo "=== 2. _PK3_ICO: полный первый стек ==="
grep "_PK3_ICO" "$L" | head -1 | python3 -c "
import sys, json
line = sys.stdin.readline()
i = line.find('{')
d = json.loads(line[i:])
for k in ('source','kind','message','url','ua','user_id','ip'):
    print(f'  {k}: {d.get(k)}')
print('  stack:')
for s in (d.get('stack') or '').split('\n')[:8]:
    print('    ', s)
"
echo
echo "=== 3. mobile-ошибка (source=m) ==="
grep '\"source\":\"m\"' "$L" | python3 -c "
import sys, json
for line in sys.stdin:
    i = line.find('{')
    try:
        d = json.loads(line[i:])
    except Exception:
        continue
    if d.get('source') != 'm':
        continue
    print('  ---')
    for k in ('kind','message','url','ua','endpoint','status','field_employee_id'):
        print(f'  {k}: {d.get(k)}')
"
echo
echo "=== 4. директор-аналитика: остался ли 42P02? ==="
grep "director-analytics" "$L" | grep -c "42P02\|there is no parameter"
echo "  (0 = дефект aP5.params закрыт)"
grep "director-analytics" "$L" | grep -o '"message":"[^"]*"' | sort | uniq -c | head -5
echo
echo "=== 5. outcome-match-queue: 404 остались? ==="
grep -c "outcome-match-queue" "$L"
grep "outcome-match-queue" "$L" | grep -o '"statusCode":[0-9]*' | sort | uniq -c
echo
echo "=== 6. office_not_confirmed ==="
grep -c "office_not_confirmed" "$L" || echo 0
echo
echo "=== 7. splitPct / showModal / participant / require ==="
for p in "splitPct" "reading 'showModal'" "participant is not defined" "require is not defined"; do
  printf "  %-28s %s\n" "$p" "$(grep -c "$p" "$L" || echo 0)"
done
