// Аудит: db.query с плейсхолдерами $N, но без массива параметров.
const fs = require('fs');
const file = process.argv[2] || 'src/routes/director-analytics.js';
const s = fs.readFileSync(file, 'utf8');
const lines = s.split('\n');
const results = [];

// Ищем "db.query(`" и парсим до закрывающей обратной кавычки
const marker = 'db.query(';
let i = 0;
while (true) {
  const idx = s.indexOf(marker, i);
  if (idx < 0) break;
  i = idx + marker.length;
  const lineNo = s.slice(0, idx).split('\n').length;
  // пропускаем пробелы/переводы строк
  let j = i;
  while (j < s.length && /\s/.test(s[j])) j++;
  if (s[j] !== '`') continue; // не шаблонная строка (например db.query('...')
  const tplStart = j;
  // ищем конец шаблонной строки (не учитывая ${ } вложенность — грубо, но достаточно)
  let k = tplStart + 1;
  let depth = 0;
  while (k < s.length) {
    const ch = s[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === '$' && s[k + 1] === '{') { depth++; k += 2; continue; }
    if (depth > 0) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      k++;
      continue;
    }
    if (ch === '`') break;
    k++;
  }
  const sql = s.slice(tplStart + 1, k);
  const after = s.slice(k + 1, k + 200);
  // что идёт после закрывающей кавычки: ")" сразу = параметров нет
  const tailTrim = after.replace(/^\s*/, '');
  const hasParams = !tailTrim.startsWith(')');
  const paramArg = hasParams ? tailTrim.slice(0, 60).replace(/\n/g, ' ') : '(нет)';
  // плейсхолдеры: $1..$9 в самом SQL, плюс подстановки
  const literalPlaceholders = (sql.match(/\$\d+/g) || []).sort();
  if (!hasParams && literalPlaceholders.length) {
    results.push({ line: lineNo, placeholders: literalPlaceholders, paramArg, snippet: sql.trim().slice(0, 90).replace(/\n/g, ' ') });
  }
}
console.log(JSON.stringify(results, null, 1));
console.log('всего таких: ' + results.length);
