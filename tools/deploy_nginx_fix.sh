#!/bin/bash
# Исправление rewrite: $1 захватывал второй "assets/", путь не менялся → цикл.
# Было:  rewrite ^/m/assets/(assets/.*)$ /m/assets/$1 last;   (даёт тот же путь)
# Стало: rewrite ^/m/assets/assets/(.*)$ /m/assets/$1 last;   (срезает сегмент)
set -e
CONF=/etc/nginx/sites-enabled/asgard-crm
BAK="/root/snapshots/nginx-fix-$(date +%Y%m%d-%H%M%S).conf"

echo "=== 1. ДО ==="
grep -n "rewrite .*assets" "$CONF" || true
echo

cp "$CONF" "$BAK"
echo "=== 2. бэкап: $BAK ==="
echo

echo "=== 3. правка ==="
python3 - "$CONF" <<'PY'
import sys
p = sys.argv[1]
src = open(p, encoding='utf-8').read()
old = r'        rewrite ^/m/assets/(assets/.*)$ /m/assets/$1 last;'
new = r'        rewrite ^/m/assets/assets/(.*)$ /m/assets/$1 last;'
if old not in src:
    print("  СТОП: не нашёл старую строку")
    sys.exit(1)
src = src.replace(old, new, 1)
open(p, 'w', encoding='utf-8').write(src)
print("  исправлено")
PY
echo

echo "=== 4. ПОСЛЕ ==="
grep -n "rewrite .*assets" "$CONF"
echo

echo "=== 5. nginx -t ==="
if nginx -t 2>&1; then echo "  валиден"; else echo "  БИТ → откат"; cp "$BAK" "$CONF"; exit 1; fi
echo

echo "=== 6. reload ==="
systemctl reload nginx
sleep 2
systemctl is-active nginx
echo

echo "=== 7. проверка через nginx (443) ==="
for u in /m/assets/assets/vendor-react-ClAD8ofx.js /m/assets/assets/FieldPinSetup-D-2d2iSZ.js /m/assets/assets/DirectorsInbox-CEAD2F0U.js; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo "ERR")
  echo "  $code  $u"
done
echo
echo "=== 8. обычный путь не сломан ==="
for u in /m/ /m/assets/index-Cf1EtUH0.js /m/assets/vendor-react-ClAD8ofx.js; do
  code=$(curl -s -k -o /dev/null -w "%{http_code}" "https://asgard-crm.ru$u" --resolve "asgard-crm.ru:443:127.0.0.1" 2>/dev/null || echo "ERR")
  echo "  $code  $u"
done
echo
echo "=== 9. циклов больше нет? ==="
tail -3 /var/log/nginx/error.log | grep -c "redirection cycle" || echo "  0 циклов"
