#!/bin/bash
# Сверка локального дерева с продом по конкретным файлам батча.
cd /var/www/asgard-crm || exit 1
echo "=== ПРОД: версия и оболочка ==="
grep -o "ASGARD_SHELL_VERSION = '[^']*'" public/index.html | head -1
grep -o "const SHELL_VERSION = '[^']*'" public/sw.js | head -1
echo
echo "=== ПРОД md5 (6 файлов батча) ==="
md5sum \
  src/routes/director-analytics.js \
  src/routes/field-academy.js \
  src/routes/tenders-registry.js \
  public/assets/js/db.js \
  public/assets/js/warehouse-v2-equipment.js \
  public/index.html \
  public/sw.js 2>/dev/null
echo
echo "=== ПРОД: признаки старых дефектов (должно быть 0) ==="
echo -n "  aP5.params:            "; grep -c "aP5\.params)" src/routes/director-analytics.js 2>/dev/null || echo 0
echo -n "  outcome-match-queue:   "; grep -c "outcome-match-queue" src/routes/tenders-registry.js 2>/dev/null || echo 0
echo -n "  already_passed:        "; grep -c "already_passed" src/routes/field-academy.js 2>/dev/null || echo 0
echo -n "  e.code = err.code:     "; grep -c "e\.code = err\.code" public/assets/js/db.js 2>/dev/null || echo 0
echo -n "  showModal undefined fix: "; grep -c "showModal недоступен" public/assets/js/warehouse-v2-equipment.js 2>/dev/null || echo 0
echo
echo "=== nginx: страховка /m/assets/assets/ ==="
grep -c "location /m/assets/assets/" /etc/nginx/sites-enabled/asgard-crm 2>/dev/null || echo "0 (в sites-enabled)"
grep -rn "assets/assets" /etc/nginx/sites-enabled/ 2>/dev/null | head -3 || echo "нет"
