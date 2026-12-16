#!/usr/bin/env bash
# Пост-установочная настройка пароля стенда + проверки через HTTPS.
set -euo pipefail

PASS="${1:-AsgardFace2026}"

rm -f /opt/asgard-face/models/buffalo_l.zip

HASH=$(openssl passwd -apr1 "$PASS")
printf 'asgard:%s\n' "$HASH" > /etc/nginx/face-test.htpasswd
chmod 0640 /etc/nginx/face-test.htpasswd
chown root:www-data /etc/nginx/face-test.htpasswd

nginx -t 2>&1 | tail -2
systemctl reload nginx

echo "--- без пароля (ожидаем 401)"
curl -s -o /dev/null -w 'api=%{http_code} '   -k https://asgard-crm.ru/face/api/v1/health
curl -s -o /dev/null -w 'shell=%{http_code}\n' -k https://asgard-crm.ru/face/

echo "--- с паролем (ожидаем 200)"
curl -s -o /dev/null -w 'api=%{http_code} '    -k -u "asgard:$PASS" https://asgard-crm.ru/face/api/v1/health
curl -s -o /dev/null -w 'shell=%{http_code} '  -k -u "asgard:$PASS" https://asgard-crm.ru/face/
curl -s -o /dev/null -w 'js=%{http_code} '     -k -u "asgard:$PASS" https://asgard-crm.ru/face/app.js
curl -s -o /dev/null -w 'css=%{http_code} '    -k -u "asgard:$PASS" https://asgard-crm.ru/face/app.css
curl -s -o /dev/null -w 'logo=%{http_code}\n'  -k -u "asgard:$PASS" https://asgard-crm.ru/face/logo.png

echo "--- health"
curl -s -k -u "asgard:$PASS" https://asgard-crm.ru/face/api/v1/health
echo

echo "--- утечки исходников (ожидаем 401 или 404)"
for p in core/engine.py SPEC.md deploy/install.sh .venv/bin/python tools/fetch_models.py; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -k "https://asgard-crm.ru/face/$p")
  echo "  $p -> $code"
done

echo "--- прод-CRM не задет"
curl -s -o /dev/null -w 'root=%{http_code} ' -k https://asgard-crm.ru/
curl -s -o /dev/null -w 'api=%{http_code}\n' -k https://asgard-crm.ru/api/health

echo "--- диск"
df -h / | tail -1

echo
echo "Пароль стенда: $PASS (логин asgard)"
