#!/usr/bin/env node
/**
 * verify_d568_cash_lock.test.js — страж единого ключа advisory-замка кассы.
 *
 * ── Дефект (D-568, тринадцатый L3-аудит 13.12.2026) ──────────────────────────
 * Ключ был объявлен в трёх местах и по-разному:
 *   src/routes/cash.js             → 42
 *   src/routes/payroll-dashboard.js → 42
 *   src/services/approvalService.js → hashtext('cash_balance_log') = −2125714703
 *
 * `pg_advisory_xact_lock(42)` и `pg_advisory_xact_lock(hashtext(...))` — два
 * РАЗНЫХ мьютекса. Роут `PUT /api/cash/:id/issue` и сервис `issueCash` друг
 * друга не ждали: оба читали один остаток и оба писали от него. Потерянное
 * списание завышало учётный остаток, по завышенному остатку проходила выдача
 * наличных сверх фактических денег.
 *
 * ── Что проверяем ────────────────────────────────────────────────────────────
 * 1. В коде НЕТ литерала-ключа кассы (42) и НЕТ hashtext('cash_balance_log') —
 *    иначе ключ снова может разойтись.
 * 2. Все три файла берут ключ из src/lib/cash-balance.js.
 * 3. Модуль экспортирует один ключ и функцию lockCash.
 * 4. Значение ключа 42 (пространство замков не меняется для идущих транзакций).
 *
 * Запуск: node tests/verify_d568_cash_lock.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  PASS  ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

/** Убрать // и /* *\/ комментарии — иначе упоминание дефекта в пояснении
 *  считается самим дефектом. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');
}

console.log('=== 1. модуль — единственный источник ключа ===');

const libSrc = read('src/lib/cash-balance.js');
check('объявляет CASH_ADVISORY_LOCK_KEY', /const CASH_ADVISORY_LOCK_KEY\s*=\s*42\s*;/.test(libSrc),
  'const CASH_ADVISORY_LOCK_KEY = 42');
check('экспортирует CASH_ADVISORY_LOCK_KEY', /module\.exports[\s\S]*CASH_ADVISORY_LOCK_KEY/.test(libSrc));
check('экспортирует lockCash', /module\.exports[\s\S]*lockCash/.test(libSrc));
check('lockCash реально берёт замок',
  /async function lockCash[\s\S]{0,200}pg_advisory_xact_lock/.test(libSrc));

const lib = require(path.join(ROOT, 'src', 'lib', 'cash-balance.js'));
check('require отдаёт число 42', lib.CASH_ADVISORY_LOCK_KEY === 42, String(lib.CASH_ADVISORY_LOCK_KEY));
check('require отдаёт функцию lockCash', typeof lib.lockCash === 'function');

console.log('\n=== 2. нигде нет второго ключа ===');

const FILES = [
  'src/routes/cash.js',
  'src/routes/payroll-dashboard.js',
  'src/services/approvalService.js',
];

for (const rel of FILES) {
  const src = read(rel);
  const code = stripComments(src);   // проверяем КОД, не пояснения

  // Литерал 42 как ключ замка — дефект, если не через модуль.
  const literalKey = /CASH_ADVISORY_LOCK_KEY\s*=\s*42\s*;/.test(code);
  check(rel + ': нет собственного объявления ключа = 42', !literalKey);

  // hashtext('cash_balance_log') — второй ключ.
  const hashed = /hashtext\('cash_balance_log'\)/.test(code);
  check(rel + ": нет hashtext('cash_balance_log')", !hashed);

  // Импорт единого модуля.
  const imports = /require\('\.\.\/lib\/cash-balance'\)/.test(code);
  check(rel + ': импортирует ../lib/cash-balance', imports);
}

console.log('\n=== 3. ключ берётся из модуля, а не из числа ===');

const cashSrc = read('src/routes/cash.js');
check('cash.js: ключ = cashBalance.CASH_ADVISORY_LOCK_KEY',
  /CASH_ADVISORY_LOCK_KEY\s*=\s*cashBalance\.CASH_ADVISORY_LOCK_KEY\s*;/.test(cashSrc));

const paySrc = read('src/routes/payroll-dashboard.js');
check('payroll-dashboard.js: ключ = cashLedger.CASH_ADVISORY_LOCK_KEY',
  /CASH_ADVISORY_LOCK_KEY\s*=\s*cashLedger\.CASH_ADVISORY_LOCK_KEY\s*;/.test(paySrc));

const apprSrc = read('src/services/approvalService.js');
const lockCalls = (apprSrc.match(/cashBalance\.lockCash\(client\)/g) || []).length;
check('approvalService.js: обе выдачи через cashBalance.lockCash', lockCalls === 2,
  'найдено вызовов: ' + lockCalls);

console.log('\n=== 4. остаток проверяется ДО списания в выдаче по заявке ===');

// Ищем в ветке PUT /:id/issue проверку amount > currentBalance до INSERT.
// Внимание: в обработчике ДВЕ ветки — СЗ-перевод (касса не трогается) и
// нал из главной кассы. Проверка остатка нужна именно во второй, поэтому
// отсчёт идёт от маркера кассовой ветки, а не от начала обработчика.
const issueStart = cashSrc.indexOf("fastify.put('/:id/issue'");
const cashBranch = cashSrc.indexOf('выдача из главной кассы налом', issueStart);
const issueBlock = cashBranch > 0
  ? cashSrc.slice(cashBranch, cashBranch + 4000)
  : cashSrc.slice(issueStart, issueStart + 6000);

check('в /:id/issue есть сравнение amount > currentBalance',
  /if\s*\(\s*amount\s*>\s*currentBalance\s*\+\s*0\.005\s*\)/.test(issueBlock),
  'amount > currentBalance + 0.005');
check('нехватка средств отдаётся кодом insufficient_balance',
  /code:\s*'insufficient_balance'/.test(issueBlock));

// Порядок: проверка остатка должна идти РАНЬШЕ UPDATE cash_requests.
const idxCheck = issueBlock.indexOf('amount > currentBalance');
const idxUpdate = issueBlock.indexOf("SET status = 'money_issued'");
check('проверка остатка стоит ДО списания (UPDATE)', idxCheck > 0 && idxUpdate > 0 && idxCheck < idxUpdate,
  'проверка@' + idxCheck + ' < update@' + idxUpdate);

/* === 5. контракт 409: одно тело на ВСЕ пути ===
   Верификатор 3-го раунда: последовательный повтор отдавал
   `{ code: 'already_issued' }`, а гоночный (ловушка `__already_issued__`) —
   голый `{ error }`. Клиент, ветвящийся по `code`, в гонке его не получал.
   Здесь проверка СТАТИЧЕСКАЯ (по исходнику), поэтому гейт остаётся локальным
   и не требует живого двойника. Поведение проверяет отдельный набор
   `tests/verify_d568_issue_status.test.js` (он ходит по HTTP и в run_guards
   НЕ входит именно по этой причине). */
console.log('\n=== 5. контракт 409 — единое тело на все пути ===');

check('есть помощник alreadyIssuedReply',
  /function\s+alreadyIssuedReply\s*\(\s*reply\s*,\s*status\s*\)/.test(cashSrc));

check('помощник отдаёт 409 с code=already_issued',
  /function\s+alreadyIssuedReply[\s\S]{0,400}?code:\s*'already_issued'/.test(cashSrc));

const helperUses = (cashSrc.match(/return\s+alreadyIssuedReply\(/g) || []).length;
check('помощник используется в 3 местах (pre-check + 2 ловушки гонки)',
  helperUses === 3, 'найдено вызовов: ' + helperUses);

// Голых 409 «уже выдана» без code остаться не должно. Тело самого помощника
// из проверки исключаем — там `code` стоит следующей строкой, и наивный
// регекс принял бы его за голый ответ (ложное срабатывание).
const cashNoHelper = cashSrc.replace(
  /function\s+alreadyIssuedReply[\s\S]*?\n  \}/, '/* helper */');
const bare409 = cashNoHelper.match(/reply\.code\(409\)\.send\(\{\s*error:\s*'Заявка уже выдана[^}]*\}\)/g) || [];
check('нет голых 409 {error} для «уже выдана»', bare409.length === 0,
  'голых ответов: ' + bare409.length);

// Pre-check обязан различать «уже выдана» (409) и «не согласована» (400).
check('pre-check различает 409 (выдана) и 400 (не согласована)',
  /ISSUED_STATUSES[\s\S]{0,200}?alreadyIssuedReply/.test(cashSrc) &&
  /status\s*!==\s*'approved'/.test(cashSrc));

console.log('\n──────────────────────────────────────');
console.log('  PASS: ' + pass + '   FAIL: ' + fail);
console.log(fail === 0 ? '  ИТОГ: D-568 CASH-LOCK OK' : '  ИТОГ: D-568 ПРОВАЛ');
process.exit(fail === 0 ? 0 : 1);
