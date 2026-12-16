#!/usr/bin/env bash
# Проверка статики стенда после деплоя (включая ассеты Face Mesh).
set -uo pipefail

AUTH="asgard:AsgardFace2026"
BASE="https://asgard-crm.ru"

urls=(
  "/face/"
  "/face/app.js"
  "/face/guide.js"
  "/face/facemesh.js"
  "/face/mp_vision.mjs"
  "/face/mp_wasm/vision_wasm_internal.wasm"
  "/face/assets/face_landmarker.task"
)

for u in "${urls[@]}"; do
  printf '%-46s ' "$u"
  curl -s -o /dev/null -w '%{http_code} %{size_download}\n' -k -u "$AUTH" "$BASE$u"
done
