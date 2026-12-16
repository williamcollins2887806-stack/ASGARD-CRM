#!/usr/bin/env bash
set -uo pipefail
echo "=== есть ли полный report_json в payload_json последних записей:"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT id, action, length(payload_json::text) AS payload_len,
          jsonb_array_length(COALESCE(payload_json->'report_json'->'dv_positions','[]'::jsonb)) AS dv_pos
     FROM tender_rp_review_log WHERE tender_id=2138 ORDER BY id DESC LIMIT 8;"
echo
echo "=== почему оборвалось: последние 8 строк вокруг раунда 3:"
grep -nE 'раунд 3|Раунд 3|stop|length|обрез|токен|finish' /tmp/rerun-2138.log | tail -12
echo
echo "=== размер ответа в раундах (по прогрессу):"
grep -oE 'ответ: [0-9]+ симв' /tmp/rerun-2138.log | sed 's/ответ: //;s/ симв//' | sort -n | tail -3
