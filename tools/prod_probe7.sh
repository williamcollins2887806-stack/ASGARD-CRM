#!/bin/bash
P=/var/www/asgard-crm/public/m/assets
E=$P/index-C7Y7Jeei.js
echo "=== entry: есть ли addEventListener(error) / unhandledrejection ==="
grep -c "unhandledrejection" $E
grep -o "addEventListener(\`error\`" $E | head -3
grep -o "addEventListener(\"error\"" $E | head -3
echo "=== entry: импортирует ли reportClientError ==="
grep -o "reportClientError-[A-Za-z0-9]*\.js" $E | head -3
echo "=== entry: componentDidCatch / boundary ==="
grep -c "componentDidCatch" $E
grep -o "getDerivedStateFromError" $E | head -2
echo "=== entry: размер и первые 300 символов ==="
head -c 300 $E
echo
echo "=== где реально живёт installGlobalErrorListeners (исходник) ==="
grep -rn "installGlobalErrorListeners" /var/www/asgard-crm/public/mobile-app/src/ | head
echo "=== main.jsx в проде ==="
cat /var/www/asgard-crm/public/mobile-app/src/main.jsx
echo "=== дата main.jsx и git ==="
ls -la /var/www/asgard-crm/public/mobile-app/src/main.jsx /var/www/asgard-crm/public/mobile-app/src/lib/reportClientError.js
echo "=== локальный исходник vs прод (md5) ==="
md5sum /var/www/asgard-crm/public/mobile-app/src/main.jsx /var/www/asgard-crm/public/mobile-app/src/lib/reportClientError.js
