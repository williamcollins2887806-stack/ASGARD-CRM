#!/bin/bash
# Состояние оболочки на проде
cd /var/www/asgard-crm || exit 1
echo "commit: $(git rev-parse HEAD 2>/dev/null)"
echo "branch: $(git rev-parse --abbrev-ref HEAD 2>/dev/null)"
echo "dirty:  $(git status --porcelain 2>/dev/null | wc -l)"
echo
for f in public/sw.js public/index.html public/h/sw.js public/h/index.html public/ting/index.html public/ting-tv/index.html; do
  v=$(grep -m1 -oE "SHELL_VERSION = '[0-9.]+'" "$f" 2>/dev/null | grep -oE "[0-9.]+")
  [ -z "$v" ] && v=$(grep -m1 -oE "ASGARD_SHELL_VERSION = '[0-9.]+'" "$f" 2>/dev/null | grep -oE "[0-9.]+")
  [ -z "$v" ] && v=$(grep -m1 -oE "var VER = '[0-9.]+'" "$f" 2>/dev/null | grep -oE "[0-9.]+")
  [ -z "$v" ] && v=$(grep -m1 -oE '\?v=[0-9.]+' "$f" 2>/dev/null | head -1)
  printf '%-28s %s\n' "$f" "${v:--}"
done
echo
echo "--- иконки Тинга на проде ---"
for f in public/assets/js/ting_icon_paths.js public/assets/icons/ting-sprite.svg public/assets/js/ting_icons.js; do
  if [ -f "$f" ]; then
    printf '%-45s %8s байт  %s\n' "$f" "$(stat -c%s "$f")" "$(md5sum "$f" | cut -c1-12)"
  else
    printf '%-45s ОТСУТСТВУЕТ\n' "$f"
  fi
done
echo
echo "--- есть ли залитые пути в проде? ---"
grep -c "M18.985 6v5.006" public/assets/js/ting_icon_paths.js 2>/dev/null | sed 's/^/chat solid: /'
grep -c "M7.44 20.97" public/assets/js/ting_icon_paths.js 2>/dev/null | sed 's/^/people filled: /'
