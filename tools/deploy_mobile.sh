#!/bin/bash
# Мобильный бандл /m/ — РАСПАКОВКА БЕЗ УДАЛЕНИЯ старых чанков.
# Клиенты с закэшированным index.html запросят старые имена — они должны остаться.
set -e
P=/var/www/asgard-crm
cd "$P"

echo "=== 0. ДО ==="
echo -n "  файлов в public/m/assets: "; ls public/m/assets | wc -l
echo -n "  entry: "; grep -o 'assets/index-[A-Za-z0-9_-]*\.js' public/m/index.html | head -1
echo

echo "=== 1. бэкап ==="
mkdir -p /tmp/rollback-logs72h/m
cp public/m/index.html /tmp/rollback-logs72h/m/index.html
echo "  index.html сохранён"
echo

echo "=== 2. распаковка БЕЗ --delete (старые чанки остаются) ==="
tar -xzf /tmp/m-bundle.tar.gz -C public/m/
echo "  распаковано"
echo

echo "=== 3. ПОСЛЕ ==="
echo -n "  файлов в public/m/assets: "; ls public/m/assets | wc -l
echo -n "  entry: "; grep -o 'assets/index-[A-Za-z0-9_-]*\.js' public/m/index.html | head -1
echo

echo "=== 4. правка квиза на месте? ==="
f=$(grep -l "already_passed" public/m/assets/FieldAcademyQuiz-*.js 2>/dev/null | head -1)
if [ -n "$f" ]; then echo "  ДА: $f"; else echo "  НЕТ — правка не доехала"; exit 1; fi
echo

echo "=== 5. все ссылки из index.html существуют? ==="
missing=0
for ref in $(grep -o '/m/assets/[A-Za-z0-9_.-]*' public/m/index.html | sort -u); do
  rel="public${ref}"
  if [ ! -f "$rel" ]; then echo "  ОТСУТСТВУЕТ: $ref"; missing=$((missing+1)); fi
done
echo "  отсутствующих ссылок: $missing"
echo

echo "=== 6. старые чанки НЕ удалены (проверка нескольких известных) ==="
for old in DirectorsInbox-CEAD2F0U.js FieldPinSetup-D-2d2iSZ.js vendor-react-ClAD8ofx.js; do
  if [ -f "public/m/assets/$old" ]; then echo "  есть: $old"; else echo "  ПРОПАЛ: $old"; fi
done
echo

echo "=== 7. HTTP ==="
for u in /m/ /m/assets/index-Cf1EtUH0.js; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000$u" -H "Host: asgard-crm.ru")
  echo "  $code  $u"
done
