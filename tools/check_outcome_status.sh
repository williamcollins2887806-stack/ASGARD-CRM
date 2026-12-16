#!/bin/bash
L=/tmp/asgard_24h.log
echo "=== outcome-match-queue: сырые строки ==="
grep "outcome-match-queue" "$L" | head -4 | cut -c1-180
echo "..."
echo "=== по reqId: метод + статус ==="
python3 - "$L" <<'PY'
import sys, re
lines = open(sys.argv[1], encoding='utf-8', errors='replace').read().splitlines()
reqs = {}
for line in lines:
    m = re.search(r'"reqId":"([^"]+)"', line)
    if not m: continue
    rid = m.group(1); s = reqs.setdefault(rid, {'ts': line[:15]})
    if '"req"' in line:
        um = re.search(r'"url":"([^"]*)"', line)
        mm = re.search(r'"method":"([^"]*)"', line)
        if um: s['url'] = um.group(1)
        if mm: s['method'] = mm.group(1)
    if '"res"' in line:
        sm = re.search(r'"statusCode":(\d+)', line)
        if sm: s['status'] = int(sm.group(1))
rows = [v for v in reqs.values() if 'outcome-match' in v.get('url','')]
from collections import Counter
print('всего запросов:', len(rows))
print('статусы:', Counter(r.get('status') for r in rows))
for r in sorted(rows, key=lambda x: x['ts']):
    print(f"  {r['ts']}  {r.get('method','?')}  {r.get('status','?')}  {r.get('url','')[:70]}")
PY
