#!/usr/bin/env bash
set -uo pipefail
echo "=== максимум символов ответа по раундам:"
python3 - <<'PY'
import re
t = open('/tmp/rerun-2138.log', encoding='utf-8', errors='replace').read()
mx = {}
cur = 0
for line in t.splitlines():
    m = re.search(r'раунд (\d+)\)$', line)
    if m:
        cur = int(m.group(1)); continue
    m = re.search(r'ответ: (\d+) симв', line)
    if m and cur:
        mx[cur] = max(mx.get(cur, 0), int(m.group(1)))
for k in sorted(mx):
    print(f'  раунд {k}: {mx[k]} симв. (~{int(mx[k]/3.2)} токенов)')
PY
echo
echo "=== таблицы истории/ревизий:"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name ~ '(review|revision|history|audit)' ORDER BY 1;"
echo "=== есть ли снимок отчёта до перепрогона (updated_at 09:04):"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT id, updated_at, jsonb_array_length(COALESCE(report_json->'dv_positions','[]'::jsonb)) AS positions
     FROM tender_rp_reviews WHERE tender_id=2138 ORDER BY id;"
echo "=== бэкап карточки до прогона? (snapshots)"
ls -1 /root/snapshots/ 2>/dev/null | tail -3
