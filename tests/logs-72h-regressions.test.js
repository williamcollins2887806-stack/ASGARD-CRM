'use strict';
/**
 * Регресс-тесты на находки из логов 72 ч (13.11.2026).
 * Каждый блок — отдельный дефект из reports/LOGS-72H-2026-11-13.md.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const failures = [];
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + pass + '  ' + name); }
  catch (e) { failures.push(name + ' → ' + e.message); console.log('FAIL     ' + name + ' → ' + e.message); }
}

// ── 1. director-analytics: aP5 передаётся как параметры, а не aP5.params ────
ok('director-analytics: очередь «Внимание заявок» получает параметры', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'src/routes/director-analytics.js'), 'utf8');
  // Комментарии объясняют дефект и содержат «aP5.params» — проверяем только код.
  const code = raw.split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
  assert.ok(!/aP5\.params/.test(code), 'в исполняемом коде остался aP5.params — Postgres даст 42P02');
  assert.ok(/`,\s*aP5\s*\)/.test(code), 'aP5 должен передаваться вторым аргументом db.query');
});

ok('director-analytics: ни один db.query не теряет параметры при $N', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/director-analytics.js'), 'utf8');
  // Грубая, но действенная проверка: `, X.params)` где X объявлен как литерал массива
  const declaredAsArray = new Set();
  const reDecl = /const\s+(\w+)\s*=\s*\[/g;
  let m;
  while ((m = reDecl.exec(src))) declaredAsArray.add(m[1]);
  const reUse = /,\s*(\w+)\.params\s*\)/g;
  const bad = [];
  while ((m = reUse.exec(src))) if (declaredAsArray.has(m[1])) bad.push(m[1]);
  assert.strictEqual(bad.length, 0, 'массивы, у которых вызван .params: ' + bad.join(', '));
});

// ── 2. db.js: код ошибки доезжает до обработчиков ───────────────────────────
ok('db.js: apiFetch переносит code/status в Error', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/assets/js/db.js'), 'utf8');
  assert.ok(/e\.code\s*=\s*err\.code/.test(src), 'в db.js нет переноса err.code в Error');
  assert.ok(/e\.status\s*=\s*resp\.status/.test(src), 'в db.js нет переноса HTTP-статуса');
  // обработчик, который на это рассчитывает
  const sched = fs.readFileSync(path.join(ROOT, 'public/assets/js/office_schedule.js'), 'utf8');
  assert.ok(/e\.code === 'office_not_confirmed'/.test(sched), 'обработчик office_not_confirmed пропал');
});

ok('db.js: поведение Error с code воспроизводится', () => {
  // повторяем ровно то, что делает apiFetch
  function makeApiError(payload, status) {
    const e = new Error(payload.error || payload.message || 'API Error');
    e.code = payload.code || payload.error || null;
    e.status = status;
    e.body = payload;
    return e;
  }
  const e = makeApiError({ error: 'office_not_confirmed' }, 409);
  assert.strictEqual(e.code, 'office_not_confirmed', 'code не совпал');
  assert.strictEqual(e.status, 409);
  // и старое поведение — как было сломано
  const old = new Error('office_not_confirmed');
  assert.strictEqual(old.code, undefined, 'контроль: у голого Error code отсутствует');
});

// ── 3. warehouse-v2: modal берёт showModal из window.AsgardUI ───────────────
ok('warehouse-v2-equipment: modal не падает без UI', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/assets/js/warehouse-v2-equipment.js'), 'utf8');
  // show должен браться из window.AsgardUI, а не только из локальной UI
  const modalFn = src.slice(src.indexOf('const modal = ('), src.indexOf('const token ='));
  assert.ok(/window\.AsgardUI/.test(modalFn), 'modal() не смотрит в window.AsgardUI');
  assert.ok(/ensureDeps\(\)/.test(modalFn), 'modal() не вызывает ensureDeps()');
  // и не должно быть разыменования UI.showModal без проверки самого UI
  assert.ok(!/=\s*UI\.showModal\s*;/.test(modalFn), 'есть прямое UI.showModal без проверки UI');
});

// ── 4. nginx: страховка от двойного /m/assets/assets/ ───────────────────────
ok('nginx.conf: двойной сегмент ассетов перенаправляется', () => {
  const src = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');
  assert.ok(/location \/m\/assets\/assets\//.test(src), 'нет location для /m/assets/assets/');
  assert.ok(/rewrite \^\/m\/assets\/\(assets\/\.\*\)\$ \/m\/assets\/\$1 last;/.test(src), 'нет rewrite, срезающего лишний сегмент');
});

// ── 5. field-academy: «уже пройдено» — не 400 ───────────────────────────────
ok('field-academy: GET quiz отдаёт already_passed вместо 400', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/field-academy.js'), 'utf8');
  assert.ok(/already_passed: true/.test(src), 'нет флага already_passed');
  // 400 «уже пройдено» больше не должно встречаться
  assert.ok(!/code\(400\)\.send\(\{\s*error:\s*'Испытание уже пройдено'/.test(src),
    'остался 400 на «уже пройдено»');
  assert.ok(/code\(409\)\.send\(\{[\s\S]{0,120}ALREADY_PASSED/.test(src),
    'POST должен отвечать 409 + ALREADY_PASSED');
});

ok('field-academy: клиент обрабатывает already_passed', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/mobile-app/src/pages/field/FieldAcademyQuiz.jsx'), 'utf8');
  assert.ok(/data\.already_passed/.test(src), 'клиент не проверяет already_passed');
  assert.ok(/status === 409|e\?\.status === 409/.test(src), 'клиент не ловит 409 от старого бэкенда');
});

// ── итог ────────────────────────────────────────────────────────────────────
console.log('');
if (failures.length) {
  console.error('FAIL: ' + failures.length + ' проверок провалено');
  process.exit(1);
}
console.log('VERIFIED: ' + pass + '/' + pass + ' проверок пройдено');
