#!/usr/bin/env bash
# Проверка, что на проде лежит именно новая версия оболочки.
set -uo pipefail

AUTH="asgard:AsgardFace2026"
BASE="https://asgard-crm.ru"

echo "=== версия в index.html:"
curl -s -k -u "$AUTH" "$BASE/face/" | grep -oE '(app\.js|app\.css)\?v=[0-9a-z-]+' | sort -u

echo
echo "=== маркеры в коде (должны быть > 0):"
printf 'app.js  pose-auto:      '; curl -s -k -u "$AUTH" "$BASE/face/app.js" | grep -c "pose-auto" || true
printf 'app.js  window.__guide: '; curl -s -k -u "$AUTH" "$BASE/face/app.js" | grep -c "window.__guide" || true
printf 'guide.js FACE_TESS:     '; curl -s -k -u "$AUTH" "$BASE/face/guide.js" | grep -c "FACE_TESSELATION" || true
printf 'facemesh TESSELATION:   '; curl -s -k -u "$AUTH" "$BASE/face/facemesh.js" | grep -c "FACE_LANDMARKS_TESSELATION" || true

echo
echo "=== статус сервисов:"
systemctl is-active asgard-face nginx 2>/dev/null || true
