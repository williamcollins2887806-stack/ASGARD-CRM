#!/bin/bash
# Добавление страховки /m/assets/assets/ в БОЕВОЙ nginx-конфиг.
# С бэкапом, проверкой nginx -t и авто-откатом при ошибке.
set -e
CONF=/etc/nginx/sites-enabled/asgard-crm
BAK="/root/snapshots/nginx-$(date +%Y%m%d-%H%M%S).conf"

echo "=== 1. уже есть? ==="
if grep -q "assets/assets" "$CONF"; then
  echo "  уже настроено — выхожу"
  exit 0
fi
echo "  нет, добавляю"
echo

echo "=== 2. бэкап конфига ==="
cp "$CONF" "$BAK"
echo "  $BAK"
echo

echo "=== 3. вставляю location перед общим блоком статики ==="
# Вставляем ПЕРЕД 'location ~* \.(js|css|...)' чтобы regex не перехватил раньше
python3 - "$CONF" <<'PY'
import sys
p = sys.argv[1]
src = open(p, encoding='utf-8').read()

block = """
    # Мобильный бандл: застрявший кэш старой сборки просил двойной путь
    # /m/assets/assets/x.js -> 404 -> белый экран на телефоне (13.11.2026,
    # 175 запросов от одного клиента). Новый бандл резолвит верно, но у
    # клиентов в кэше SW/HTTP живёт прежний entry. Срезаем лишний сегмент.
    location ^~ /m/assets/assets/ {
        rewrite ^/m/assets/(assets/.*)$ /m/assets/$1 last;
    }

"""
anchor = "    location ~* \\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {"
if anchor not in src:
    print("  СТОП: не нашёл якорь для вставки")
    sys.exit(1)
if 'assets/assets' in src:
    print("  уже есть")
    sys.exit(0)
src = src.replace(anchor, block + anchor, 1)
open(p, 'w', encoding='utf-8').write(src)
print("  вставлено")
PY
echo

echo "=== 4. nginx -t ==="
if nginx -t 2>&1; then
  echo "  конфиг валиден"
else
  echo "  КОНФИГ БИТ → откат"
  cp "$BAK" "$CONF"
  echo "  откатано"
  exit 1
fi
echo

echo "=== 5. reload ==="
systemctl reload nginx
sleep 2
echo -n "  nginx: "
systemctl is-active nginx
echo

echo "=== 6. проверка rewrite ==="
for u in /m/assets/assets/vendor-react-ClAD8ofx.js /m/assets/vendor-react-ClAD8ofx.js /m/assets/assets/FieldPinSetup-D-2d2iSZ.js; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  (origin)  $u"
done
echo
echo "  через nginx (443):"
for u in /m/assets/assets/vendor-react-ClAD8ofx.js /m/assets/assets/FieldPinSetup-D-2d2iSZ.js; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo "skip")
  echo "    $code  $u"
done
