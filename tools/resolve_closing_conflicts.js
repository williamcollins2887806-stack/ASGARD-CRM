/**
 * Разрешение merge-конфликтов после неудачного `git stash pop`.
 *
 * КОНТЕКСТ (23.11.2026): коммит 89545a47 («fix(calls): свой сотрудник в
 * субтитрах») затащил в HEAD маркеры конфликта в 5 файлах контура закрывающих.
 * С таким кодом сервис не стартует (node --check падает на `<<<<<<<`).
 *
 * ПОЧЕМУ БЕРЁМ «UPSTREAM», А НЕ «STASHED»:
 *   upstream — версия из основной линии, она СОДЕРЖИТ все исправления,
 *   сделанные после 17.11.2026 и проверенные на живом просмотре:
 *     - авторизация через Bearer (401 у РП, 17.11);
 *     - кнопка «нет почты — добавить» вместо простого текста (17.11);
 *     - отдельный слой предпросмотра (17.11);
 *     - toggle-all по el.checked (17.11);
 *     - право отправки canStart (сервер решает, не фронт);
 *     - фикс actName для data-act (22.11).
 *   stashed — СТАРАЯ копия, которую кто-то держал в stash с тех времён.
 *   Принять её = откатить неделю работы и вернуть уже исправленные дефекты.
 *
 * Поэтому цель — не «выбрать сторону», а сохранить upstream целиком и
 * убедиться, что в нём нет дублей кода (stash мог частично примениться).
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const APPLY = process.argv.includes('--apply');
const ROOT = path.resolve(__dirname, '..');

const FILES = [
  'public/assets/js/closing-request-modal.js',
  'public/assets/css/closing-request-modal.css',
  'src/services/closing-candidates.js',
  'src/routes/closing-requests.js',
  'src/services/closing-letter.js',
];

/** Оставить блок UPSTREAM, выбросить STASHED. Возвращает {text, count}. */
function takeUpstream(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let count = 0;
  let state = 'normal'; // normal | ours | theirs

  for (const ln of lines) {
    if (/^<<<<<<< /.test(ln)) { state = 'ours'; count++; continue; }
    if (state === 'ours' && ln === '=======') { state = 'theirs'; continue; }
    if (state === 'theirs' && /^>>>>>>> /.test(ln)) { state = 'normal'; continue; }

    if (state === 'normal' || state === 'ours') out.push(ln);
    // state === 'theirs' → строку выбрасываем
  }
  return { text: out.join('\n'), count };
}

let totalConflicts = 0;
const results = [];

for (const rel of FILES) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) { console.log(`нет файла: ${rel}`); continue; }
  const src = fs.readFileSync(p, 'utf8');
  const before = (src.match(/^<<<<<<< /gm) || []).length;
  if (!before) { console.log(`  чисто: ${rel}`); continue; }

  const { text, count } = takeUpstream(src);
  totalConflicts += count;

  // Валидация результата: маркеров нет, баланс скобок (для js/css) в порядке
  const leftover = (text.match(/^<<<<<<< |^=======$|^>>>>>>> /gm) || []).length;
  let braceBalance = null;
  if (/\.(js|css)$/.test(rel)) {
    let d = 0, bad = 0;
    for (const ch of text) {
      if (ch === '{') d++;
      else if (ch === '}') { d--; if (d < 0) bad++; }
    }
    braceBalance = { d, bad };
  }

  results.push({ rel, before, after: leftover, braceBalance });
  console.log(`  ${rel}: конфликтов ${before} → после ${leftover}`
    + (braceBalance ? ` | скобки: ${braceBalance.d}${braceBalance.bad ? ' ОТРИЦАТЕЛЬНО' : ''}` : ''));

  if (APPLY) {
    if (leftover) throw new Error(`${rel}: остались маркеры — не пишу`);
    fs.writeFileSync(p, text, 'utf8');
  }
}

// Контроль кодировки: D-142b — mojibake не должен появиться
if (APPLY) {
  console.log('\nконтроль кодировки:');
  for (const r of results) {
    const s = fs.readFileSync(path.join(ROOT, r.rel), 'utf8');
    const fffd = (s.match(/\uFFFD/g) || []).length;
    const moji = (s.match(/[╨╤╥][а-яё]/g) || []).length;
    console.log(`  ${r.rel}: U+FFFD=${fffd} mojibake=${moji}`);
    if (fffd || moji) throw new Error(`${r.rel}: кодировка испорчена`);
  }
}

console.log(`\nвсего конфликтов: ${totalConflicts}`);
if (!APPLY) console.log('DRY-RUN: ничего не записано. Для записи — --apply');
