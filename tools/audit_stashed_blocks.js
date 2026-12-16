/**
 * Проверка stashed-блоков: было ли в них что-то, чего нет в текущем файле.
 * Если stashed — просто старая копия, все его смысловые строки либо
 * повторяются в upstream, либо им соответствуют новые реализации.
 */
const { execSync } = require('child_process');
const fs = require('fs');

const FILE = 'public/assets/js/closing-request-modal.js';
const broken = execSync(`git show 8967454e:${FILE}`, { maxBuffer: 20 * 1024 * 1024 }).toString('utf8');
const cur = fs.readFileSync(FILE, 'utf8');

const lines = broken.split(/\r?\n/);
const stashedBlocks = [];
let i = 0;
while (i < lines.length) {
  if (/^<<<<<<< /.test(lines[i])) {
    let mid = -1, end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === '=======' && mid < 0) mid = j;
      if (/^>>>>>>> /.test(lines[j])) { end = j; break; }
    }
    stashedBlocks.push({ start: i + 1, lines: lines.slice(mid + 1, end) });
    i = end + 1;
  } else i++;
}

console.log(`stashed-блоков: ${stashedBlocks.length}\n`);

const curSet = new Set(cur.split(/\r?\n/).map((l) => l.trim()));

// Ключевые идентификаторы, которые могли быть только в stashed
const interesting = [];
for (const b of stashedBlocks) {
  for (const l of b.lines) {
    const t = l.trim();
    if (!t || t.startsWith('//') || t === '}') continue;
    // ищем значимые символы: вызовы функций, поля, классы
    const ids = t.match(/\b(renderPreview|STAGE_SHORT|is_test|cr-req__replies|cr-req__head|cr-req__body|cr-reply__kind|cr-chip--nomad|data-act="[^"]+")\b/g);
    if (ids) interesting.push({ block: b.start, line: t.slice(0, 110), ids });
  }
}

console.log('=== значимые конструкции из stashed: есть ли они сейчас? ===');
const seen = new Set();
for (const it of interesting) {
  const key = it.ids.join(',');
  if (seen.has(key)) continue;
  seen.add(key);
  const present = it.ids.every((id) => {
    if (id.startsWith('data-act=')) return cur.includes(id.replace(/\bdata-act="([^"]+)"\b/, 'data-act="$1"'));
    return cur.includes(id);
  });
  console.log(`  ${present ? 'есть   ' : 'ОТСУТСТВ'} ${it.ids.join(' ')}`);
}

// Проверка конкретных функций
console.log('\n=== функции/константы ===');
for (const name of ['renderPreview', 'renderPreviewLayer', 'STAGE_SHORT', 'STAGE_LABELS', 'toggleRequest', 'openLetter', 'cancelRequest', 'previewGroup', 'previewClose', 'toggleScope', 'focusEmail', 'saveContact', 'pickMail', 'editPerson']) {
  const inCur = new RegExp('\\b' + name + '\\b').test(cur);
  console.log(`  ${inCur ? 'есть   ' : 'НЕТ    '} ${name}`);
}
