#!/usr/bin/env bash
# Деплой: арифметика норм + Гант + сортировка периодов.
# ВАЖНО: h/index.html копируется из h-index.html, а не из index.html —
# 12.11.2026 путаница этих файлов положила CRM под Хугинн.
set -uo pipefail
cd /var/www/asgard-crm

cp /tmp/dep/work-norms.js          src/services/work-norms.js          || exit 1
cp /tmp/dep/rp_review_modal.js     public/assets/js/rp_review_modal.js || exit 1
cp /tmp/dep/index.html             public/index.html                   || exit 1
cp /tmp/dep/sw.js                  public/sw.js                        || exit 1
cp /tmp/dep/h-index.html           public/h/index.html                 || exit 1
cp /tmp/dep/h-sw.js                public/h/sw.js                      || exit 1

node --check src/services/work-norms.js || exit 1
node --check public/assets/js/rp_review_modal.js || exit 1

# ── Гейт оболочки: CRM и Хугинн НЕ должны быть одинаковыми ────────────────
echo "=== ГЕЙТ ОБОЛОЧКИ ==="
crm_size=$(wc -c < public/index.html)
hug_size=$(wc -c < public/h/index.html)
crm_title=$(grep -o '<title>[^<]*</title>' public/index.html | head -1)
hug_title=$(grep -o '<title>[^<]*</title>' public/h/index.html | head -1)
crm_manifest=$(grep -c '/h/manifest.webmanifest' public/index.html || true)
hug_manifest=$(grep -c '/h/manifest.webmanifest' public/h/index.html || true)
crm_smeta=$(grep -c 'asgard_smeta' public/index.html || true)

echo "CRM: $crm_size байт | $crm_title | manifest /h/ = $crm_manifest | asgard_smeta = $crm_smeta"
echo "h:   $hug_size байт | $hug_title | manifest /h/ = $hug_manifest"

fail=0
[ "$crm_size" = "$hug_size" ] && { echo "FAIL: оболочки одинакового размера — файлы перепутаны"; fail=1; }
case "$crm_title" in *Хугинн*) echo "FAIL: в CRM лежит Хугинн"; fail=1;; esac
case "$hug_title" in *"АСГАРД CRM"*) echo "FAIL: в h/ лежит CRM"; fail=1;; esac
[ "$crm_manifest" != "0" ] && { echo "FAIL: в CRM манифест Хугинна"; fail=1; }
[ "$hug_manifest" = "0" ] && { echo "FAIL: в h/ нет манифеста Хугинна"; fail=1; }
[ "$crm_smeta" = "0" ] && { echo "FAIL: в CRM нет подключения сметы"; fail=1; }
[ "$fail" = "1" ] && { echo "ДЕПЛОЙ ОСТАНОВЛЕН — оболочка не та"; exit 1; }
echo "OK — оболочки на своих местах"

echo "=== маркеры кода ==="
echo "finalizeFromHours: $(grep -c 'finalizeFromHours' src/services/work-norms.js)"
echo "periodSpanFromLabel: $(grep -c 'periodSpanFromLabel' public/assets/js/rp_review_modal.js)"
echo "periodSortKey: $(grep -c 'periodSortKey' public/assets/js/rp_review_modal.js)"
echo "версия: $(grep -o "SHELL_VERSION = '[0-9.]*'" public/sw.js | head -1)"

systemctl restart asgard-crm
sleep 4
systemctl is-active asgard-crm
for i in 1 2 3 4 5 6; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true)
  echo "try_$i=$code"
  [ "$code" = "200" ] && break
  sleep 2
done

echo "=== что отдаётся ==="
echo "title /:  $(curl -s http://127.0.0.1:3000/ | grep -o '<title>[^<]*</title>' | head -1)"
echo "title /h: $(curl -s http://127.0.0.1:3000/h/ | grep -o '<title>[^<]*</title>' | head -1)"
