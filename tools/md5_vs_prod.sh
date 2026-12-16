#!/bin/bash
# Сравнение md5: локальные файлы против прода. Читает /tmp/local_md5.txt
# Файл создан на Windows: снимаем CR и BOM, иначе путь не находится.
cd /var/www/asgard-crm || exit 1
DIFF=0; NEW=0; SAME=0
echo "=== РАСХОЖДЕНИЯ локальное vs прод ==="
while IFS= read -r line; do
  line=$(printf '%s' "$line" | tr -d '\r' | sed 's/^\xEF\xBB\xBF//')
  [ -z "$line" ] && continue
  h=$(printf '%s' "$line" | cut -d' ' -f1)
  f=$(printf '%s' "$line" | cut -d' ' -f3-)
  [ -z "$f" ] && continue
  if [ -f "$f" ]; then
    ph=$(md5sum "$f" | cut -d' ' -f1)
    if [ "$h" != "$ph" ]; then
      echo "DIFF  $f"
      DIFF=$((DIFF+1))
    else
      SAME=$((SAME+1))
    fi
  else
    echo "NEW   $f"
    NEW=$((NEW+1))
  fi
done < /tmp/local_md5.txt
echo
echo "ИТОГО: изменённых $DIFF, отсутствующих на проде $NEW, идентичных $SAME"
