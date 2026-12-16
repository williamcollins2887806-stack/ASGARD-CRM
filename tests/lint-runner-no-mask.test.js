#!/usr/bin/env node
/**
 * Тест-страж для `npm run lint` (D-567, 13.12.2026).
 *
 * ── Что защищаем ─────────────────────────────────────────────────────────────
 * В `package.json` стояло `eslint src/ … && eslint public/assets/js/ …`.
 * `&&` останавливает цепочку на первом ненулевом коде выхода, а ESLint
 * возвращает 1, когда нашёл ошибки. Значит, пока бэкенд красный, фронтенд
 * НЕ ЛИНТОВАЛСЯ, и его ошибки были невидимы. 13.12.2026 так скрывались 5
 * ошибок (`no-useless-catch`, `no-unreachable`).
 *
 * ── Что проверяет этот тест ──────────────────────────────────────────────────
 * 1. В `scripts.lint` нет `&&` — обе области запускаются независимо.
 * 2. Раннер знает ровно две области (бэкенд + фронтенд).
 * 3. Живой негативный контроль: кладём по ошибке в КАЖДУЮ область и требуем,
 *    чтобы обе попали в итог. Иначе «починка» не доказана.
 *
 * Запуск: node tests/lint-runner-no-mask.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  PASS  ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== 1. scripts.lint не маскирует вторую область ===');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lint = String(pkg.scripts.lint || '');

check('scripts.lint существует', !!lint, lint);
check('в scripts.lint НЕТ оператора &&', !lint.includes('&&'), lint);
check('scripts.lint идёт через tools/lint-all.js', /lint-all\.js/.test(lint), lint);
check('lint:fix тоже без &&', !String(pkg.scripts['lint:fix'] || '').includes('&&'),
  String(pkg.scripts['lint:fix'] || ''));

console.log('\n=== 2. раннер покрывает обе области ===');

const runner = require(path.join(ROOT, 'tools', 'lint-all.js'));
const areas = runner.AREAS.map((a) => a.name);

check('областей ровно две', areas.length === 2, areas.join(', '));
check('есть backend (src/)', areas.includes('backend'), areas.join(', '));
check('есть frontend (public/assets/js/)', areas.includes('frontend'), areas.join(', '));

console.log('\n=== 3. живой негативный контроль: обе ошибки видны сразу ===');

const probeBackend = path.join(ROOT, 'src', '_lint_guard_backend.js');
const probeFrontend = path.join(ROOT, 'public', 'assets', 'js', '_lint_guard_frontend.js');

const probeBackendSrc = "'use strict';\n"
  + '/* Временный пробник теста-стража (D-567). */\n'
  + 'module.exports = function probe() { return notDefinedGuardProbe; };\n';
const probeFrontendSrc = "'use strict';\n"
  + '/* Временный пробник теста-стража (D-567). */\n'
  + 'window.probeGuard = function () { return 1; window.neverGuard = 2; };\n';

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { fs.unlinkSync(probeBackend); } catch (_) { /* уже нет */ }
  try { fs.unlinkSync(probeFrontend); } catch (_) { /* уже нет */ }
}
process.on('exit', cleanup);

try {
  fs.writeFileSync(probeBackend, probeBackendSrc, 'utf8');
  fs.writeFileSync(probeFrontend, probeFrontendSrc, 'utf8');

  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'lint-all.js')], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');

  check('раннер вернул код 1 (есть ошибки)', r.status === 1, 'exit=' + r.status);
  check('ошибка БЭКЕНДА попала в вывод',
    /_lint_guard_backend\.js/.test(out) && /no-undef/.test(out), 'no-undef');
  check('ошибка ФРОНТЕНДА попала в вывод',
    /_lint_guard_frontend\.js/.test(out) && /no-unreachable/.test(out), 'no-unreachable');
  check('обе области отчитались в одной строке итога',
    /ИТОГ:.*2 ошибок/.test(out), (out.match(/ИТОГ:.*/) || [''])[0].trim());

  const backendLine = (out.match(/\[backend\][^\n]*/) || [''])[0];
  const frontendLine = (out.match(/\[frontend\][^\n]*/) || [''])[0];
  check('backend-строка сообщает 1 ошибку', /1 ошибок/.test(backendLine), backendLine.trim());
  check('frontend-строка сообщает 1 ошибку', /1 ошибок/.test(frontendLine), frontendLine.trim());
} finally {
  cleanup();
}

check('пробники удалены', !fs.existsSync(probeBackend) && !fs.existsSync(probeFrontend),
  'оба файла убраны');

console.log('\n──────────────────────────────────────');
console.log('  PASS: ' + pass + '   FAIL: ' + fail);
console.log(fail === 0 ? '  ИТОГ: LINT-RUNNER OK' : '  ИТОГ: LINT-RUNNER ПРОВАЛ');
process.exit(fail === 0 ? 0 : 1);
