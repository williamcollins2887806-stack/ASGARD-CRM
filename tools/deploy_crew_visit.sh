#!/usr/bin/env bash
# Деплой: состав бригады по заездам (план + смета).
set -uo pipefail
cd /var/www/asgard-crm

cp /tmp/dep3/visit-plan.js         src/services/visit-plan.js         || exit 1
cp /tmp/dep3/asgard-smeta.js       src/services/asgard-smeta.js       || exit 1
cp /tmp/dep3/mimir-tender-stages.js src/services/mimir-tender-stages.js || exit 1
cp /tmp/dep3/pm-duty.js            src/routes/pm-duty.js              || exit 1
cp /tmp/dep3/asgard_smeta.js       public/assets/js/asgard_smeta.js   || exit 1
cp /tmp/dep3/index.html            public/index.html                  || exit 1
cp /tmp/dep3/sw.js                 public/sw.js                       || exit 1
cp /tmp/dep3/h-index.html          public/h/index.html                || exit 1
cp /tmp/dep3/h-sw.js               public/h/sw.js                     || exit 1

node --check src/services/visit-plan.js || exit 1
node --check src/services/asgard-smeta.js || exit 1
node --check src/services/mimir-tender-stages.js || exit 1
node --check src/routes/pm-duty.js || exit 1

echo "=== ГЕЙТ ОБОЛОЧКИ ==="
crm=$(grep -o '<title>[^<]*</title>' public/index.html | head -1)
hug=$(grep -o '<title>[^<]*</title>' public/h/index.html | head -1)
crm_man=$(grep -c '/h/manifest.webmanifest' public/index.html || true)
hug_man=$(grep -c '/h/manifest.webmanifest' public/h/index.html || true)
crm_sm=$(grep -c 'asgard_smeta' public/index.html || true)
echo "CRM: $crm | manifest /h/=$crm_man | smeta=$crm_sm"
echo "h:   $hug | manifest /h/=$hug_man"
fail=0
case "$crm" in *Хугинн*) echo "FAIL: в CRM Хугинн"; fail=1;; esac
case "$hug" in *"АСГАРД CRM"*) echo "FAIL: в h/ CRM"; fail=1;; esac
[ "$crm_man" != "0" ] && { echo "FAIL: в CRM манифест Хугинна"; fail=1; }
[ "$hug_man" = "0" ] && { echo "FAIL: в h/ нет манифеста"; fail=1; }
[ "$crm_sm" = "0" ] && { echo "FAIL: в CRM нет сметы"; fail=1; }
[ "$fail" = "1" ] && { echo "ДЕПЛОЙ ОСТАНОВЛЕН"; exit 1; }
echo "OK — оболочки на местах"

echo "=== маркеры ==="
echo "STAY_GAP_DAYS: $(grep -o 'const STAY_GAP_DAYS = [0-9]*' src/services/visit-plan.js)"
echo "visits_work в смете: $(grep -c 'visits_work' src/services/asgard-smeta.js)"
echo "people в плане: $(grep -c 'people,' src/services/mimir-tender-stages.js)"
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
echo "title /:  $(curl -s http://127.0.0.1:3000/ | grep -o '<title>[^<]*</title>' | head -1)"
echo "title /h: $(curl -s http://127.0.0.1:3000/h/ | grep -o '<title>[^<]*</title>' | head -1)"
