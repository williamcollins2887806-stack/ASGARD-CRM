// Проверка области действия: все НОВЫЕ правила (после маркера V501)
// обязаны быть ограничены .dh-table, иначе можно задеть чужие таблицы.
const fs = require('fs');
const s = fs.readFileSync('public/assets/css/doc-hub.css', 'utf8');

// Отрезаем комментарии, чтобы не путать текст с селекторами.
const marker = s.indexOf('/* ═══ V501');
const block = s.slice(marker).replace(/\/\*[\s\S]*?\*\//g, '');

const selectors = [];
const re = /(^|\})\s*([^{}]+?)\s*\{/g;
let m;
while ((m = re.exec(block)) !== null) {
  const raw = m[2].trim();
  if (!raw || raw.startsWith('@')) continue;
  raw.split(',').map(x => x.trim()).filter(Boolean).forEach(x => selectors.push(x));
}

let bad = 0;
for (const sel of selectors) {
  if (!sel.includes('.dh-table')) { console.log('  ВНЕ .dh-table:', sel); bad++; }
}
console.log(`Селекторов в блоке V501: ${selectors.length}`);
console.log(`Вне .dh-table: ${bad}`);
console.log(bad === 0 ? 'OK — правки не выходят за пределы таблицы Doc Hub' : 'FAIL');
process.exit(bad === 0 ? 0 : 1);
