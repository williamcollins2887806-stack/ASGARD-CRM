#!/bin/bash
# Пост-деплой проверка Тинга
echo "=== HTTP-статусы (было 404) ==="
for f in assets/js/ting_icon_paths.js assets/icons/ting-sprite.svg \
         assets/js/ting_icons.js assets/css/ting.css \
         assets/js/ting_page.js public/ting/index.html ting/ ting-tv/; do
  case "$f" in
    public/*) url="https://asgard-crm.ru/${f#public/}" ;;
    *)        url="https://asgard-crm.ru/$f" ;;
  esac
  printf '  %-32s %s\n' "$f" "$(curl -sk -o /dev/null -w '%{http_code}' "$url")"
done

echo
echo "=== содержимое отдаётся правильное? ==="
echo -n "ting_icon_paths размер: "
curl -sk "https://asgard-crm.ru/assets/js/ting_icon_paths.js?v=20.28.593" | wc -c
echo -n "  chat solid в ответе: "
curl -sk "https://asgard-crm.ru/assets/js/ting_icon_paths.js" | grep -c "M18.985 6v5.006"
echo -n "  people filled в ответе: "
curl -sk "https://asgard-crm.ru/assets/js/ting_icon_paths.js" | grep -c "M7.44 20.97"

echo
echo "=== версия в отданном ting/index.html ==="
curl -sk https://asgard-crm.ru/ting/ | grep -oE '\?v=20\.28\.[0-9]+' | sort -u | head -3

echo
echo "=== index.html на проде ссылается на существующие файлы? ==="
for f in assets/js/ting_icon_paths.js assets/icons/ting-sprite.svg; do
  printf '  %-32s %s\n' "$f" "$(curl -sk -o /dev/null -w '%{http_code}' "https://asgard-crm.ru/$f?v=20.28.593")"
done
