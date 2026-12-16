#!/bin/sh
# Переименовать все файлы в каталоге в плоские имена asgard_N.ext.
# Нужно потому, что Node не открывает файлы с именами из U+FFFD
# (байты cp866 потеряны при чтении ZIP без флага UTF-8).
set -e
D="$1"
i=0
find "$D" -type f -print0 | sort -z | while IFS= read -r -d '' f; do
  i=$((i+1))
  ext="${f##*.}"
  mv -- "$f" "$D/asgard_$i.$ext" 2>/dev/null || true
done
exit 0
