#!/usr/bin/env bash
set -uo pipefail
echo "=== последний JSON-отчёт:"
python3 - <<'PY'
import json, re
t = open('/tmp/rerun-2138.log', encoding='utf-8', errors='replace').read()
starts = [m.start() for m in re.finditer(r'^\{', t, re.M)]
if not starts:
    print('JSON не найден'); raise SystemExit
raw = t[starts[-1]:]
try:
    d = json.loads(raw)
except Exception as e:
    print('парсинг не удался:', e); print(raw[:1200]); raise SystemExit
for k in ['positions','norm_filled','with_period','with_clean_count','with_objects',
          'mtr_suggestions','visits','trip_count','visit_mode','incomplete','periods']:
    print(f'{k}: {d.get(k)}')
print('sample[0]:', json.dumps(d.get('sample', [{}])[0], ensure_ascii=False)[:400])
print('calc_plan:', d.get('calc_plan'))
print('smeta:', d.get('smeta'))
PY
echo
echo "=== почему раунд 3 пустой (хвост лога):"
grep -nE 'раунд|Раунд|Добор|incomplete|обрез|length|стоп' /tmp/rerun-2138.log | tail -20
