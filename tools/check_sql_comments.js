'use strict';
// Проверка SQL-комментариев в шаблонных строках: вложенный /* ... /* ломает
// запрос («unterminated /* comment»). Ловим баланс по каждому SQL-блоку.
const fs = require('fs');
const s = fs.readFileSync(process.argv[2], 'utf8');
let depth = 0; let bad = 0; let line = 1; let worst = null;
let inLine = false;
for (let i = 0; i < s.length - 1; i++) {
  const c = s[i];
  if (c === '\n') { line++; inLine = false; continue; }
  if (inLine) continue;
  if (depth === 0 && c === '/' && s[i + 1] === '/') { inLine = true; i++; continue; }
  if (c === '/' && s[i + 1] === '*') {
    if (depth > 0) { bad++; worst = worst || line; }
    depth++; i++;
  } else if (c === '*' && s[i + 1] === '/') {
    depth--; i++;
  }
}
console.log(`${process.argv[2]}: вложенных открытий ${bad}, незакрытых ${depth}${worst ? ', первая вложенность на строке ' + worst : ''}`);
process.exit(bad === 0 && depth === 0 ? 0 : 1);
