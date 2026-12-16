#!/bin/bash
D=/var/www/asgard-crm/public/m/assets
echo "=== 1. preload helper в проде: как строится URL ==="
grep -o 'r=function(e){return`[^`]*`+e}' $D/vendor-router-*.js | head -3
echo
echo "=== 2. есть ли base './' (ломаный вариант) ==="
grep -o 'new URL(e,import.meta.url)' $D/*.js 2>/dev/null | head -3
grep -o 'import\.meta\.url' $D/index-*.js $D/vendor-router-*.js 2>/dev/null | head -3
echo
echo "=== 3. проверка реального URL чанка из entry ==="
node -e "
const fs=require('fs');
const f='$D/index-C7Y7Jeei.js';
const c=fs.readFileSync(f,'utf8');
const m=c.match(/m\.f=\[([^\]]{0,200})/);
console.log('первые deps:', m ? m[1].slice(0,150) : 'нет');
const hasLom='/m/'.length>0;
console.log('есть ли строка /m/ в entry:', c.includes('\`/m/\`'));
"
echo
echo "=== 4. что отдаёт HTTP: путь из index.html ==="
grep -o 'src="/m/assets/[^"]*"' /var/www/asgard-crm/public/m/index.html | head -2
echo
echo "=== 5. старые index-*.js в /m/assets (мусор от прошлых сборок) ==="
ls -la --time-style=+%F_%T $D/index-*.js 2>/dev/null | head -10
echo
echo "=== 6. all: сколько index-*.js всего ==="
ls $D/index-*.js 2>/dev/null | wc -l
