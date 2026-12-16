#!/usr/bin/env bash
# Диагностика статики: content-type и первые байты ответа.
set -uo pipefail

AUTH="asgard:AsgardFace2026"
BASE="https://asgard-crm.ru"

for u in /face/facemesh.js /face/mp_vision.mjs /face/app.js /face/assets/face_landmarker.task; do
  echo "--- $u"
  curl -s -I -k -u "$AUTH" "$BASE$u" | grep -iE '^(content-type|content-length|HTTP)'
done

echo
echo "=== начало facemesh.js (первые 120 байт):"
curl -s -k -u "$AUTH" "$BASE/face/facemesh.js" | head -c 120
echo
