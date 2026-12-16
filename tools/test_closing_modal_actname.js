/**
 * Негативный контроль теста на data-act/actName.
 *
 * ВАЖНО: работает на КОПИИ файла в temp. Первая версия правила боевой файл
 * и не всегда успевала восстановить — из-за этого в рабочем дереве остался
 * откаченный `actions[act]` и баг «вернулся» (поймано 22.11.2026).
 * Боевой файл не трогаем вообще.
 *
 * Запуск: node tools/test_closing_modal_actname.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'public/assets/js/closing-request-modal.js');
const TEST = path.join(ROOT, 'tests/closing-requests.test.js');

const original = fs.readFileSync(SRC, 'utf8');

// 1. Боевой файл обязан быть с фиксом.
if (!/actions\[act\] \|\| actions\[actName\(act\)\]/.test(original)) {
  console.log('FAIL — в рабочем файле нет фикса actName: баг не исправлен');
  process.exit(1);
}

// 2. Готовим копию с дефектом и подсовываем её тесту.
const broken = original.replace(
  'const fn = actions[act] || actions[actName(act)];',
  'const fn = actions[act];'
);
if (broken === original) {
  console.log('FAIL — не удалось построить дефектную копию');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actname-'));
const tmpFile = path.join(tmpDir, 'closing-request-modal.js');
fs.writeFileSync(tmpFile, broken, 'utf8');

// Тест читает MODAL_JS — смотрим, как именно, и подменяем путь через env.
const testSrc = fs.readFileSync(TEST, 'utf8');
const m = testSrc.match(/const MODAL_JS\s*=\s*([^;]+);/);
console.log('тест читает модалку как:', m ? m[1].trim() : '(не найдено)');

// Если тест читает по фиксированному пути — правим временную копию теста.
const tmpTest = path.join(tmpDir, 'closing-requests.test.js');
const patchedTest = testSrc.replace(
  /const MODAL_JS\s*=\s*([^;]+);/,
  `const MODAL_JS = require('fs').readFileSync(${JSON.stringify(tmpFile)}, 'utf8');`
);
fs.writeFileSync(tmpTest, patchedTest, 'utf8');

// Копируем рядом остальные зависимости теста (он может требовать другие файлы)
for (const rel of ['src', 'public', 'tests']) {
  const target = path.join(tmpDir, rel);
  if (!fs.existsSync(target)) {
    try { fs.symlinkSync(path.join(ROOT, rel), target, 'junction'); } catch (e) { /* не критично */ }
  }
}

let caught = false;
try {
  execFileSync('node', [tmpTest], { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
} catch (e) {
  caught = true;
  const out = String(e.stdout || '') + String(e.stderr || '');
  const line = out.split('\n').find((l) => l.includes('data-act с дефисом'));
  console.log('дефектная копия → тест упал, как и должен');
  if (line) console.log('  ', line.trim());
}

// 3. Боевой файл не должен измениться.
const after = fs.readFileSync(SRC, 'utf8');
console.log('боевой файл не тронут:', after === original);

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ok */ }

const ok = caught && after === original;
console.log(ok
  ? 'PASS — негативный контроль: тест ловит дефект, файл цел'
  : 'FAIL — контроль не сработал');
process.exit(ok ? 0 : 1);
