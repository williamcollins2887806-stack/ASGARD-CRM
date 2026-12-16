// Точная диагностика: почему shell_guard считает modal ?v= неподнятым.
const { execSync } = require('child_process');
const fs = require('fs');

const baseRef = fs.readFileSync('tests/reports/.last-verified', 'utf8').trim();
const oldHtml = execSync(`git show ${baseRef}:public/index.html`, { maxBuffer: 5 * 1024 * 1024 }).toString('utf8');
const newHtml = fs.readFileSync('public/index.html', 'utf8');

const files = ['assets/css/closing-request-modal.css', 'assets/js/closing-request-modal.js'];

for (const rel of files) {
  const re = new RegExp('(?:src|href)="' + rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\?v=([0-9A-Za-z.\\-]+)"');
  const mo = oldHtml.match(re);
  const mn = newHtml.match(re);
  console.log(`${rel}`);
  console.log(`  base(${baseRef.slice(0, 8)}): ${mo ? mo[1] : 'НЕТ'}`);
  console.log(`  сейчас:                   ${mn ? mn[1] : 'НЕТ'}`);
  console.log(`  одинаковые: ${mo && mn && mo[1] === mn[1]}`);
}

// Изменены ли файлы относительно базы?
const changed = execSync(`git diff --name-only ${baseRef}`, { encoding: 'utf8' }).split('\n').filter(Boolean);
console.log('\nизменённые файлы относительно базы (assets):');
changed.filter((p) => p.startsWith('public/assets/') && /\.(js|css)$/.test(p)).forEach((p) => console.log('  ' + p));
