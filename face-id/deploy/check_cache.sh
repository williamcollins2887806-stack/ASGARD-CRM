#!/usr/bin/env bash
# Проверка кеш-заголовков и версии статики стенда.
set -uo pipefail

AUTH="asgard:AsgardFace2026"
BASE="https://asgard-crm.ru"

for u in /face/ /face/guide.js /face/app.js /face/facemesh.js; do
  echo "--- $u"
  curl -s -I -k -u "$AUTH" "$BASE$u" | grep -iE '^(HTTP|content-length|cache-control|etag|last-modified|expires)'
done

echo
echo "=== есть ли новая триангуляция в guide.js на сервере:"
curl -s -k -u "$AUTH" "$BASE/face/guide.js" | grep -c "FACE_TESSELATION" || true
echo "=== есть ли pose-auto в app.js (авто-ракурс):"
curl -s -k -u "$AUTH" "$BASE/face/app.js" | grep -c "pose-auto" || true
