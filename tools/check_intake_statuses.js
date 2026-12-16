// Ищем все статусы doc_email_intake в коде и сверяем с constraint.
const fs = require('fs');
const path = require('path');

const ALLOWED = new Set(['parsed', 'needs_manual', 'linked', 'rejected', 'failed']);
const FILES = [
  'src/services/doc-email-intake.js',
  'src/services/closing-intake.js',
  'src/services/imap.js',
  'src/services/doc-attachments.js',
];

const found = new Map();
for (const f of FILES) {
  const p = path.resolve(__dirname, '..', f);
  if (!fs.existsSync(p)) continue;
  const s = fs.readFileSync(p, 'utf8');
  // INSERT INTO doc_email_intake ... VALUES ($1,$2,'STATUS'
  const re = /INSERT INTO doc_email_intake[\s\S]{0,400}?VALUES\s*\(\s*\$1\s*,\s*\$2\s*,\s*'([a-z_]+)'/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const st = m[1];
    if (!found.has(st)) found.set(st, []);
    found.get(st).push(f);
  }
  // UPDATE ... SET status = 'X'
  const re2 = /UPDATE doc_email_intake[\s\S]{0,200}?SET\s+status\s*=\s*'([a-z_]+)'/gi;
  while ((m = re2.exec(s)) !== null) {
    const st = m[1];
    if (!found.has(st)) found.set(st, []);
    found.get(st).push(f + ' (update)');
  }
}

console.log('статусы, которые код пишет в doc_email_intake:');
let bad = 0;
for (const [st, files] of [...found.entries()].sort()) {
  const ok = ALLOWED.has(st);
  if (!ok) bad++;
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} '${st}'  ← ${[...new Set(files)].join(', ')}`);
}
console.log('\nдопустимо constraint: ' + [...ALLOWED].join(', '));
console.log(bad === 0
  ? 'ИТОГ: OK — все статусы допустимы'
  : `ИТОГ: FAIL — недопустимых: ${bad}`);
process.exit(bad ? 1 : 0);
