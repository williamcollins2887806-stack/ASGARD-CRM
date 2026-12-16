#!/usr/bin/env bash
# Деплой: порог заездов 25 дней + ожидание на объекте.
# ГЕЙТ ОБОЛОЧКИ: CRM и Хугинн копируются из РАЗНЫХ файлов.
set -uo pipefail
cd /var/www/asgard-crm

cp /tmp/dep2/visit-plan.js    src/services/visit-plan.js    || exit 1
cp /tmp/dep2/asgard-smeta.js  src/services/asgard-smeta.js  || exit 1
cp /tmp/dep2/pm-duty.js       src/routes/pm-duty.js         || exit 1
cp /tmp/dep2/asgard_smeta.js  public/assets/js/asgard_smeta.js || exit 1
cp /tmp/dep2/index.html       public/index.html             || exit 1
cp /tmp/dep2/sw.js            public/sw.js                  || exit 1
cp /tmp/dep2/h-index.html     public/h/index.html           || exit 1
cp /tmp/dep2/h-sw.js          public/h/sw.js                || exit 1

node --check src/services/visit-plan.js || exit 1
node --check src/services/asgard-smeta.js || exit 1
node --check src/routes/pm-duty.js || exit 1

echo "=== ГЕЙТ ОБОЛОЧКИ ==="
crm_size=$(wc -c < public/index.html)
hug_size=$(wc -c < public/h/index.html)
crm_title=$(grep -o '<title>[^<]*</title>' public/index.html | head -1)
hug_title=$(grep -o '<title>[^<]*</title>' public/h/index.html | head -1)
crm_manifest=$(grep -c '/h/manifest.webmanifest' public/index.html || true)
hug_manifest=$(grep -c '/h/manifest.webmanifest' public/h/index.html || true)
crm_smeta=$(grep -c 'asgard_smeta' public/index.html || true)

echo "CRM: $crm_size | $crm_title | manifest /h/=$crm_manifest | smeta=$crm_smeta"
echo "h:   $hug_size | $hug_title | manifest /h/=$hug_manifest"

fail=0
[ "$crm_size" = "$hug_size" ] && { echo "FAIL: оболочки одинаковы — перепутаны"; fail=1; }
case "$crm_title" in *Хугинн*) echo "FAIL: в CRM Хугинн"; fail=1;; esac
case "$hug_title" in *"АСГАРД CRM"*) echo "FAIL: в h/ CRM"; fail=1;; esac
[ "$crm_manifest" != "0" ] && { echo "FAIL: в CRM манифест Хугинна"; fail=1; }
[ "$hug_manifest" = "0" ] && { echo "FAIL: в h/ нет манифеста"; fail=1; }
[ "$crm_smeta" = "0" ] && { echo "FAIL: в CRM нет сметы"; fail=1; }
[ "$fail" = "1" ] && { echo "ДЕПЛОЙ ОСТАНОВЛЕН"; exit 1; }
echo "OK — оболочки на местах"

echo "=== маркеры ==="
echo "STAY_GAP_DAYS: $(grep -o 'const STAY_GAP_DAYS = [0-9]*' src/services/visit-plan.js)"
echo "rate_wait: $(grep -c 'rate_wait' src/services/asgard-smeta.js)"
echo "c3 строка: $(grep -c \"id: 'c3'\" src/services/asgard-smeta.js)"
echo "wait_days_per_trip в pm-duty: $(grep -c 'wait_days_per_trip' src/routes/pm-duty.js)"
echo "версия: $(grep -o \"SHELL_VERSION = '[0-9.]*'\" public/sw.js | head -1)"

systemctl restart asgard-crm
sleep 4
systemctl is-active asgard-crm
for i in 1 2 3 4 5 6; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true)
  echo "try_$i=$code"
  [ "$code" = "200" ] && break
  sleep 2
done

echo "=== отдача ==="
echo "title /:  $(curl -s http://127.0.0.1:3000/ | grep -o '<title>[^<]*</title>' | head -1)"
echo "title /h: $(curl -s http://127.0.0.1:3000/h/ | grep -o '<title>[^<]*</title>' | head -1)"
