#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== outcome-match-queue: статусы по времени (после деплоя 23:53) ==="
python3 - "$L" <<'PY'
import sys, re, json
lines = open(sys.argv[1], encoding='utf-8', errors='replace').read().splitlines()
reqs = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m:
        continue
    rid = m.group(1)
    s = reqs.setdefault(rid, {})
    if '"req"' in line:
        um = re.search(r'"url":"([^"]*)"', line)
        if um: s['url'] = um.group(1)
        s['ts'] = line[:15]
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))
rows = [(v.get('ts',''), v.get('status'), v.get('url','')) for v in reqs.values() if 'outcome-match' in v.get('url','')]
from collections import Counter
c = Counter((ts[:11], st) for ts, st, _ in rows)
for (day, st), n in sorted(c.items()):
    print(f'  {day}  status={st}  n={n}')
print()
print('  ДО деплоя (<= Nov 13 23:53):')
before = [r for r in rows if r[0] < 'Nov 13 23:53']
print('   ', Counter(r[1] for r in before))
print('  ПОСЛЕ деплоя (> Nov 13 23:53):')
after = [r for r in rows if r[0] > 'Nov 13 23:53']
print('   ', Counter(r[1] for r in after))
PY
echo
echo "=== /api/client-errors: 429 = ошибки теряются ==="
grep "client-errors" "$L" | grep -o '"statusCode":[0-9]*' | sort | uniq -c
echo
echo "=== 415 (Unsupported Media Type) — на чём ==="
grep -o '"statusCode":415' "$L" | wc -l
grep "415" "$L" | grep -o '"url":"[^"]*"' | sort | uniq -c
echo
echo "=== 409 personal-kanban: сколько и что ==="
grep "personal-kanban/cards" "$L" | grep -c '"statusCode":409'
echo
echo "=== все 401: пути ==="
python3 - "$L" <<'PY'
import sys, re
from collections import Counter
lines = open(sys.argv[1], encoding='utf-8', errors='replace').read().splitlines()
reqs = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m: continue
    rid = m.group(1); s = reqs.setdefault(rid, {})
    if '"req"' in line:
        um = re.search(r'"url":"([^"]*)"', line)
        if um: s['url'] = um.group(1)
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))
c = Counter()
for v in reqs.values():
    if v.get('status') == 401:
        c[re.sub(r'/\d+', '/:id', v.get('url','?').split('?')[0])] += 1
for k, n in c.most_common(15):
    print(f'  {n:3d}  401 {k}')
PY
