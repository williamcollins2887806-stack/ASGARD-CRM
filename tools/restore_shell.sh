#!/usr/bin/env bash
# ВОССТАНОВЛЕНИЕ оболочки: CRM index.html и Хугинн h/index.html были перепутаны.
# Причина: в deploy_ui2.sh оба раза копировался /tmp/ui2/index.html.
set -uo pipefail
cd /var/www/asgard-crm

echo "=== ДО восстановления:"
wc -c public/index.html public/h/index.html

cp /tmp/restore/index.html      public/index.html      || exit 1
cp /tmp/restore/h-index.html    public/h/index.html    || exit 1
cp /tmp/restore/sw.js           public/sw.js           || exit 1
cp /tmp/restore/h-sw.js         public/h/sw.js         || exit 1

echo
echo "=== ПОСЛЕ восстановления:"
wc -c public/index.html public/h/index.html

echo
echo "=== проверка: CRM должен содержать asgard_smeta, Хугинн — manifest /h/:"
echo "CRM asgard_smeta:  $(grep -c 'asgard_smeta' public/index.html)"
echo "CRM заголовок:     $(grep -o '<title>[^<]*</title>' public/index.html | head -1)"
echo "h  manifest /h/:   $(grep -c '/h/manifest.webmanifest' public/h/index.html)"
echo "h  заголовок:      $(grep -o '<title>[^<]*</title>' public/h/index.html | head -1)"

echo
echo "=== версии:"
grep -o "SHELL_VERSION = '[0-9.]*'" public/sw.js | head -1
grep -o "ASGARD_SHELL_VERSION = '[0-9.]*'" public/index.html | head -1
grep -o "SHELL_VERSION = '[0-9.]*'" public/h/sw.js | head -1

echo
echo "=== отдача:"
curl -s -o /dev/null -w "root=%{http_code} size=%{size_download}\n" http://127.0.0.1:3000/
curl -s -o /dev/null -w "h=%{http_code} size=%{size_download}\n" http://127.0.0.1:3000/h/
echo "title /:  $(curl -s http://127.0.0.1:3000/ | grep -o '<title>[^<]*</title>' | head -1)"
echo "title /h: $(curl -s http://127.0.0.1:3000/h/ | grep -o '<title>[^<]*</title>' | head -1)"

systemctl restart asgard-crm
sleep 3
systemctl is-active asgard-crm
for i in 1 2 3 4 5 6; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true)
  echo "try_$i=$code"
  [ "$code" = "200" ] && break
  sleep 2
done
