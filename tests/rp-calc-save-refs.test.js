#!/usr/bin/env node
'use strict';
/**
 * Регресс: сохранение просчёта не должно падать на ReferenceError.
 *
 * ── Инцидент 02.12.2026 ──────────────────────────────────────────────────
 * Денис (соисполнитель, id 4705) заполнил просчёт #2215, вышел и вернулся —
 * смета пропала, в интерфейсе «Ошибка. Не удалось выполнить».
 *
 * Из журнала прода:
 *   ReferenceError: API is not defined
 *     at saveAsDraft (rp_calc_modal.js:3618)
 *     at autosaveNow (rp_calc_modal.js:2256)
 *
 * Причина: в `rp_calc_modal.js` стояло `API.saveRpMyDraft(...)`, но `API` в
 * этом модуле не существует — правильное имя `api()` (хелпер над
 * `window.AsgardRegistryApi`). Каждое автосохранение соисполнителя падало,
 * в `tender_rp_review_participant_drafts.draft_json` оставалось `{}`.
 * Та же ошибка была в `API.loadRpMyDraft` — черновик ещё и не подгружался.
 *
 * Запуск: node tests/rp-calc-save-refs.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CALC = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'rp_calc_modal.js'), 'utf8');

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Код без комментариев: ложные срабатывания на текст в комментариях. */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

const CODE = codeOnly(CALC);

check('в rp_calc_modal нет вызовов несуществующего API.*', () => {
  const hits = [...CODE.matchAll(/\bAPI\.(\w+)/g)].map((m) => m[1]);
  assert.strictEqual(hits.length, 0,
    'найдены вызовы API.* (должно быть api()): ' + [...new Set(hits)].join(', ')
    + ' — каждое сохранение упадёт с ReferenceError');
});

check('сохранение черновика идёт через api() с фолбэком на прямой PUT', () => {
  const i = CODE.indexOf('function saveAsDraft');
  assert.ok(i > 0, 'saveAsDraft не найдена');
  const body = CODE.slice(i, i + 2600);
  assert.ok(/const A = api\(\)/.test(body), 'нет api() в saveAsDraft');
  assert.ok(/saveRpMyDraft/.test(body), 'не вызывается saveRpMyDraft');
  assert.ok(/\/rp-review\/my-draft/.test(body),
    'нет прямого PUT-фолбэка: без реестрового API черновик снова потеряется');
});

check('загрузка черновика идёт через api(), а не API', () => {
  const i = CODE.indexOf('loadRpMyDraft');
  assert.ok(i > 0, 'loadRpMyDraft не найден');
  const around = CODE.slice(Math.max(0, i - 400), i + 200);
  assert.ok(/api\(\)/.test(around), 'загрузка черновика не использует api()');
  assert.ok(!/\bAPI\.loadRpMyDraft/.test(around), 'остался вызов API.loadRpMyDraft');
});

check('хелпер api() объявлен в модуле', () => {
  assert.ok(/function api\(\)/.test(CODE), 'нет хелпера api()');
  assert.ok(/window\.AsgardRegistryApi/.test(CODE),
    'api() не возвращает window.AsgardRegistryApi');
});

check('страховка в localStorage существует и поднимается', () => {
  assert.ok(/function stashCalc/.test(CODE), 'нет stashCalc — правки не переживут уход');
  assert.ok(/function restoreCalcStash/.test(CODE), 'нет restoreCalcStash');
  assert.ok(/rpcalc_unsaved_/.test(CODE), 'нет ключа страховки');
});

check('сохранение показывает реальную ошибку, а не молчит', () => {
  const i = CODE.indexOf('function saveAsDraft');
  const body = CODE.slice(i, i + 3400);
  assert.ok(/\.catch\(function \(e\)/.test(body), 'нет обработки ошибки сохранения');
  assert.ok(/toast\('Ошибка', msg, 'err'\)/.test(body), 'ошибка не показывается пользователю');
  assert.ok(/paintSaveIndicator\('Не сохранено'/.test(body),
    'индикатор не сообщает, что данные не сохранены');
});

check('buildPayload не выбрасывает посчитанную смету без флага smetaReady', () => {
  // Второй дефект инцидента 02.12.2026: у соисполнителя `smetaReady` был
  // false, хотя `state.estimate.rows` содержал 84 строки. `buildPayload`
  // клал в черновик только report_json без asgard_smeta — Денис вернулся в
  // пустую форму. Отсутствие флага не равно «сметы нет».
  const i = CODE.indexOf('function buildPayload');
  assert.ok(i > 0, 'buildPayload не найдена');
  const body = CODE.slice(i, i + 1200);
  assert.ok(/estRows\s*>\s*0/.test(body),
    'нет проверки наличия строк сметы — посчитанная смета потеряется');
  assert.ok(/ready\s*=\s*!!state\.demo\s*\|\|\s*!!state\.smetaReady\s*\|\|\s*estRows/.test(body),
    'флаг ready не учитывает фактические строки сметы');
});

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
