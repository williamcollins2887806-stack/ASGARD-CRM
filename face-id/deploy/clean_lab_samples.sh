#!/usr/bin/env bash
# Удалить все образцы лаборатории (после прогонов e2e/кнопок).
set -euo pipefail

BASE=https://asgard-crm.ru/face/api/v1
AUTH="asgard:AsgardFace2026"

ids=$(curl -s -k -u "$AUTH" "$BASE/lab/samples?limit=500" \
  | tr ',' '\n' | grep -o '"id":[0-9]*' | cut -d: -f2)

if [ -z "$ids" ]; then
  echo "образцов нет"
  exit 0
fi

for id in $ids; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -k -u "$AUTH" -X DELETE "$BASE/lab/samples/$id")
  echo "  образец $id → $code"
done

echo "--- осталось:"
curl -s -k -u "$AUTH" "$BASE/lab/samples?limit=5"
echo
