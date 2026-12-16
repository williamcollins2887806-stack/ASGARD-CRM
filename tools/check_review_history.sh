#!/usr/bin/env bash
set -uo pipefail
echo "=== история карточки 2138:"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT column_name FROM information_schema.columns WHERE table_name='tender_rp_review_log' ORDER BY ordinal_position;"
echo "--- записи:"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT id, action, created_at FROM tender_rp_review_log WHERE tender_id=2138 ORDER BY id DESC LIMIT 8;"
echo
echo "=== размер log/поля (есть ли снапшот report_json):"
PGPASSWORD=123456789 psql -U asgard -d asgard_crm -A -F'|' -t -c \
  "SELECT id, action, length(COALESCE(details::text,'')) FROM tender_rp_review_log WHERE tender_id=2138 ORDER BY id DESC LIMIT 5;"
