#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== outcome-match: все строки по времени и признаку статуса ==="
python3 - "$L" <<'PY'
import sys, re
from collections import Counter
lines = open(sys.argv[1], encoding='utf-8', errors='replace').read().splitlines()

reqs = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m:
        continue
    rid = m.group(1)
    s = reqs.setdefault(rid, {'ts': line[:15]})
    if '"req"' in line and 'outcome-match' in line:
        s['hit'] = True
        um = re.search(r'"url":"([^"]*)"', line)
        mm = re.search(r'"method":"([^"]*)"', line)
        if um: s['url'] = um.group(1)
        if mm: s['method'] = mm.group(1)
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))

hits = [v for v in reqs.values() if v.get('hit')]
print('запросов к outcome-match (по req):', len(hits))
print()
DEPLOY = 'Nov 13 23:53'
before = [v for v in hits if v['ts'] < DEPLOY]
after = [v for v in hits if v['ts'] >= DEPLOY]
print('ДО деплоя 23:53 —', len(before), 'шт., статусы:', Counter(v.get('status') for v in before))
for v in sorted(before, key=lambda x: x['ts'])[:6]:
    print(f"   {v['ts']}  {v.get('method','?')}  {v.get('status','нет res')}")
print()
print('ПОСЛЕ деплоя —', len(after), 'шт., статусы:', Counter(v.get('status') for v in after))
for v in sorted(after, key=lambda x: x['ts']):
    print(f"   {v['ts']}  {v.get('method','?')}  {v.get('status','нет res')}")
print()
print('=== 404 в сыром логе по этому пути ===')
n404 = 0
for line in lines:
    if 'outcome-match' in line and '"statusCode":404' in line:
        n404 += 1
print('  строк со statusCode:404:', n404)
PY
