#!/bin/bash
# Полный скан: все ассеты из index.html прода — есть ли 404
cd /var/www/asgard-crm || exit 1

echo "=== все ссылки из прод index.html проверяем на 404 ==="
grep -oE '(src|href)="(assets/[^"?]+)' public/index.html \
  | sed -E 's/.*="//' | sort -u > /tmp/refs.txt
total=$(wc -l < /tmp/refs.txt)
echo "ссылок на assets: $total"

bad=0
while read -r rel; do
  path="public/$rel"
  if [ ! -f "$path" ]; then
    echo "  ОТСУТСТВУЕТ: $rel"
    bad=$((bad+1))
  fi
done < /tmp/refs.txt

echo "отсутствующих файлов: $bad"

echo
echo "=== то же для ting/ и ting-tv/ ==="
for html in public/ting/index.html public/ting-tv/index.html; do
  echo "--- $html ---"
  grep -oE '(src|href)="(/?)(assets/[^"?]+)' "$html" \
    | sed -E 's/.*="//; s|^/||' | sort -u > /tmp/refs2.txt
  n=0
  while read -r rel; do
    [ -z "$rel" ] && continue
    if [ ! -f "public/$rel" ]; then
      echo "  ОТСУТСТВУЕТ: $rel"
      n=$((n+1))
    fi
  done < /tmp/refs2.txt
  echo "  отсутствует: $n"
done
