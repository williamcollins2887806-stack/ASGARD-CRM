/**
 * Доказательство: что именно я сделал с файлами контура закрывающих.
 *
 * Вопрос заказчика: «ты всю СРМ откатил назад?»
 * Отвечаем фактами: сравниваем ТРИ версии каждого файла —
 *   A. bc11f1a4 — мой коммит от 22.11 (все фиксы 17–22.11);
 *   B. 8967454e — сломанный HEAD с маркерами конфликта;
 *   C. текущий файл = то, что сейчас на проде.
 */
const { execSync } = require('child_process');
const fs = require('fs');

const FILES = [
  'public/assets/js/closing-request-modal.js',
  'public/assets/css/closing-request-modal.css',
  'src/services/closing-candidates.js',
  'src/routes/closing-requests.js',
  'src/services/closing-letter.js',
  'src/services/doc-email-intake.js',
  'src/services/closing-intake.js',
];

const show = (ref, f) => {
  try {
    return execSync(`git show ${ref}:${f}`, { maxBuffer: 20 * 1024 * 1024 }).toString('utf8');
  } catch (e) { return null; }
};

const countMarkers = (s) => (s ? (s.match(/^<<<<<<< /gm) || []).length : -1);
const countLines = (s) => (s ? s.split(/\r?\n/).length : 0);

console.log('файл                                          A(bc11f1a4)  B(сломанный)  C(сейчас)  маркеры');
console.log('─'.repeat(112));

for (const f of FILES) {
  const a = show('bc11f1a4', f);
  const b = show('8967454e', f);
  const c = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  const short = f.replace(/^(public\/assets\/(js|css)\/|src\/(services|routes)\/)/, '');
  console.log(
    short.padEnd(44),
    String(countLines(a)).padStart(10),
    String(countLines(b)).padStart(12),
    String(countLines(c)).padStart(10),
    String(countMarkers(c)).padStart(8)
  );
}

// Ключевое: не потерялся ли код, который был в сломанном HEAD
// ВНЕ конфликтных блоков (то есть не «старая копия», а реальная работа).
console.log('\n=== проверка: код ВНЕ конфликтов сохранён? ===');
for (const f of FILES) {
  const b = show('8967454e', f);
  const c = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  if (!b || !c) continue;

  // убираем конфликтные блоки целиком (и upstream, и stashed)
  const outside = b
    .replace(/^<<<<<<< [\s\S]*?^>>>>>>> [^\n]*\n/gm, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));

  const cur = c.split(/\r?\n/).map((l) => l.trim());
  const curSet = new Set(cur);

  const lost = outside.filter((l) => !curSet.has(l));
  const short = f.replace(/^(public\/assets\/(js|css)\/|src\/(services|routes)\/)/, '');
  console.log(`  ${short}: строк вне конфликтов ${outside.length}, потеряно ${lost.length}`);
  if (lost.length && lost.length < 8) lost.forEach((l) => console.log('      − ' + l.slice(0, 100)));
}
