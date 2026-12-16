/**
 * Негативный контроль для check_frontend_refs.js: гейт ОБЯЗАН падать,
 * если вызов есть, а объявления нет. Иначе гейт — декорация.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(ROOT, 'public/assets/js/office_schedule.js');
const BACKUP = path.join(ROOT, 'tmp/_refs_backup.js');

let fail = 0;
const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };

const original = fs.readFileSync(TARGET, 'utf8');
fs.writeFileSync(BACKUP, original, 'utf8');

try {
  // Ломаем: переименовываем ОБЪЯВЛЕНИЕ, оставляя вызовы.
  const broken = original.replace(
    /function isArchiveYear\(planYear\)/,
    'function isArchiveYear_DISABLED(planYear)'
  );
  check('подмена применилась', broken !== original, 'regex не нашёл объявление');
  fs.writeFileSync(TARGET, broken, 'utf8');

  let exitCode = 0;
  let out = '';
  try {
    out = execFileSync(process.execPath, [path.join(ROOT, 'tools/check_frontend_refs.js')],
      { encoding: 'utf8', cwd: ROOT });
  } catch (e) {
    exitCode = e.status || 1;
    out = (e.stdout || '') + (e.stderr || '');
  }

  check('гейт падает при вызове без объявления', exitCode === 1, 'exit=' + exitCode);
  check('в выводе названа функция', /isArchiveYear/.test(out), out.slice(0, 200));
} finally {
  fs.writeFileSync(TARGET, original, 'utf8');
  fs.unlinkSync(BACKUP);
}

// Вернули — гейт снова зелёный.
let okCode = 0;
try {
  execFileSync(process.execPath, [path.join(ROOT, 'tools/check_frontend_refs.js')], { cwd: ROOT, encoding: 'utf8' });
} catch (e) { okCode = e.status || 1; }
check('после восстановления гейт зелёный', okCode === 0, 'exit=' + okCode);

console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
process.exit(fail ? 1 : 0);
