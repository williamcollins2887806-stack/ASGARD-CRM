#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm

cp /tmp/ui2/rp_calc_modal.js   public/assets/js/rp_calc_modal.js   || exit 1
cp /tmp/ui2/rp-calc-modal.css  public/assets/css/rp-calc-modal.css || exit 1
cp /tmp/ui2/index.html         public/index.html                  || exit 1
cp /tmp/ui2/sw.js              public/sw.js                       || exit 1
cp /tmp/ui2/index.html         public/h/index.html                || exit 1
cp /tmp/ui2/sw.js              public/h/sw.js                     || exit 1

node --check public/assets/js/rp_calc_modal.js || exit 1

echo "версия:        $(grep -o "SHELL_VERSION = '[0-9.]*'" public/sw.js | head -1)"
echo "dvShown:       $(grep -c 'dvShown' public/assets/js/rp_calc_modal.js)"
echo "clean_count:   $(grep -c 'clean_count' public/assets/js/rp_calc_modal.js)"
echo "rp-dv-more:    $(grep -c 'rp-dv-more' public/assets/js/rp_calc_modal.js)"
echo "карточек:      $(grep -c 'rp-calc-dv-card' public/assets/js/rp_calc_modal.js || true)"

systemctl restart asgard-crm
sleep 3
systemctl is-active asgard-crm
for i in 1 2 3 4 5 6; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true)
  echo "try_$i=$code"
  [ "$code" = "200" ] && break
  sleep 2
done
