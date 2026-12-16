#!/bin/bash
echo "=== точный разбор старого 72ч лога (13.11 14:14) ==="
python3 - /tmp/asgard_72h.log <<'PY'
import sys, re
from collections import Counter
lines = open(sys.argv[1], encoding='utf-8', errors='replace').read().splitlines()
reqs = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m: continue
    rid = m.group(1); s = reqs.setdefault(rid, {'ts': line[:15]})
    if '"req"' in line and 'outcome-match' in line:
        s['hit'] = True
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))
hits = [v for v in reqs.values() if v.get('hit')]
print('запросов к outcome-match:', len(hits))
print('статусы:', Counter(v.get('status', 'нет res') for v in hits))
print()
print('=== для сравнения: сколько ВСЕГО 404 в API за 72ч ===')
allreq = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m: continue
    rid = m.group(1); s = allreq.setdefault(rid, {})
    if '"req"' in line:
        um = re.search(r'"url":"([^"]*)"', line)
        if um: s['url'] = um.group(1)
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))
c = Counter()
for v in allreq.values():
    if v.get('status') == 404:
        c[re.sub(r'/\d+', '/:id', v.get('url','?').split('?')[0])] += 1
print('топ-10 путей с 404:')
for k, n in c.most_common(10):
    print(f'  {n:4d}  {k}')
print('всего 404:', sum(c.values()))
PY
