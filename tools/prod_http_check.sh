#!/bin/bash
# Проверка реальных HTTP-статусов на публичном домене
for f in assets/css/meet.css \
         assets/js/meet_api.js \
         assets/js/meeting_card.js \
         assets/js/protocol_editor.js \
         assets/js/protocols_page.js \
         assets/js/ting_icon_paths.js \
         assets/icons/ting-sprite.svg \
         assets/js/ting_icons.js \
         assets/css/ting.css; do
  code=$(curl -sk -o /dev/null -w '%{http_code}' "https://asgard-crm.ru/$f")
  printf '%-34s %s\n' "$f" "$code"
done
