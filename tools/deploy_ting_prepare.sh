#!/bin/bash
# Выкатка Тинга: иконки + 5 файлов, чинящих 404 на проде.
# НЕ трогает бэкенд, БД, миграции и прочие модули.
set -euo pipefail

PROD=/var/www/asgard-crm
TS=$(date +%Y%m%d-%H%M%S)
SNAP=/root/snapshots/ting-deploy-$TS

cd "$PROD" || exit 1

echo "=== 1. Снимок ==="
mkdir -p "$SNAP"
FILES=(
  public/index.html
  public/sw.js
  public/h/index.html
  public/h/sw.js
  public/ting/index.html
  public/ting-tv/index.html
  public/assets/js/ting_icons.js
  public/assets/js/ting_icon_paths.js
  public/assets/icons/ting-sprite.svg
  public/assets/js/ting_page.js
  public/assets/js/huginn_ting.js
  public/assets/js/ting_media_profile.js
  public/assets/css/ting.css
  public/assets/css/ting-tv.css
  public/assets/css/meet.css
  public/assets/js/meet_api.js
  public/assets/js/meeting_card.js
  public/assets/js/protocol_editor.js
  public/assets/js/protocols_page.js
)
for f in "${FILES[@]}"; do
  if [ -f "$f" ]; then
    mkdir -p "$SNAP/$(dirname "$f")"
    cp -a "$f" "$SNAP/$f"
  fi
done
echo "снимок: $SNAP ($(find "$SNAP" -type f | wc -l) файлов)"
echo "$SNAP" > /root/snapshots/.last-ting-deploy

echo
echo "=== 2. Контроль версии ДО ==="
grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" public/sw.js
grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" public/index.html

echo
echo "=== 3. Текущие 404 ==="
for f in assets/css/meet.css assets/js/meet_api.js assets/js/meeting_card.js \
         assets/js/protocol_editor.js assets/js/protocols_page.js \
         assets/js/ting_icon_paths.js assets/icons/ting-sprite.svg; do
  printf '  %-34s %s\n' "$f" "$(curl -sk -o /dev/null -w '%{http_code}' "https://asgard-crm.ru/$f")"
done

echo
echo "ГОТОВ к заливке. Снимок: $SNAP"
