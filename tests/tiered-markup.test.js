'use strict';

/**
 * Тесты динамической наценки по себестоимости.
 *
 * Шкала маржи (канон РП 23.11.2026):
 *   до 5 млн → ×2.00 (100 %), 5–10 млн → ×1.70 (70 %),
 *   10–30 млн → ×1.50 (50 %), свыше 30 млн → ×1.35 (35 %).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'services', 'asgard-smeta.js');
const src = fs.readFileSync(SRC, 'utf8');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('PASS ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

const fnSource = /function tieredMarkup\(cost\) \{[\s\S]*?\n\}/.exec(src);
assert.ok(fnSource, 'функция tieredMarkup не найдена в asgard-smeta.js');
const tieredMarkup = new Function('cost', fnSource[0] + '\nreturn tieredMarkup(cost);');

check('до 5 млн — маржа 100 % (×2.00)', () => {
  assert.strictEqual(tieredMarkup(1_000_000), 2.0);
  assert.strictEqual(tieredMarkup(4_999_999), 2.0);
});

check('ровно 5 млн — ступень 70 %', () => {
  assert.strictEqual(tieredMarkup(5_000_000), 1.7);
});

check('5–10 млн — маржа 70 % (×1.70)', () => {
  assert.strictEqual(tieredMarkup(5_000_001), 1.7);
  assert.strictEqual(tieredMarkup(9_999_999), 1.7);
});

check('ровно 10 млн — ступень 50 %', () => {
  assert.strictEqual(tieredMarkup(10_000_000), 1.5);
});

check('10–30 млн — маржа 50 % (×1.50)', () => {
  assert.strictEqual(tieredMarkup(10_000_001), 1.5);
  assert.strictEqual(tieredMarkup(29_999_999), 1.5);
});

check('свыше 30 млн — маржа 35 % (×1.35)', () => {
  assert.strictEqual(tieredMarkup(30_000_000), 1.35);
  assert.strictEqual(tieredMarkup(50_000_000), 1.35);
});

check('ноль и отрицательное — верхняя ступень мелких', () => {
  assert.strictEqual(tieredMarkup(0), 2.0);
  assert.strictEqual(tieredMarkup(-100), 2.0);
  assert.strictEqual(tieredMarkup(null), 2.0);
});

check('наценка применяется в recalc: цена зависит от ступени', () => {
  const smeta = require(SRC);
  const build = (days, crew) => ({
    template: 'asgard_v1',
    params: { work_days: days },
    crew: [{ code: 'slesar', role: 'Слесарь', count: crew, shifts_per_day: 1, hours_per_shift: 11 }],
    mtr: [],
    schedule: { duration_days: days, crews: 1 },
    meta: { work_duration_days: days, crews: 1 }
  });

  const small = (smeta.buildAsgardSmeta || smeta.recalcAsgardSmeta)(build(5, 1));
  const big = (smeta.buildAsgardSmeta || smeta.recalcAsgardSmeta)(build(90, 20));

  assert.ok(small.totals && small.totals.markup, 'нет markup в итогах малой сметы');
  assert.ok(big.totals && big.totals.markup, 'нет markup в итогах крупной сметы');
  assert.strictEqual(small.totals.markup, 2.0,
    'малая смета должна идти по 2.00, а не ' + small.totals.markup);
  assert.ok(big.totals.markup < 2.0,
    'крупная смета не должна идти по 2.00, получено ' + big.totals.markup);
});

check('явная настройка mark имеет приоритет над ступенью', () => {
  const smeta = require(SRC);
  const est = (smeta.buildAsgardSmeta || smeta.recalcAsgardSmeta)({
    template: 'asgard_v1',
    params: { work_days: 5, markup_multiplier: 2.5, markup_chosen: 1 },
    crew: [{ code: 'slesar', role: 'Слесарь', count: 1, shifts_per_day: 1, hours_per_shift: 11 }],
    mtr: [],
    schedule: { duration_days: 5, crews: 1 },
    meta: { work_duration_days: 5, crews: 1 }
  });
  assert.strictEqual(est.totals.markup, 2.5,
    'явный коэффициент не применился: ' + est.totals.markup);
});

check('дефолт 1.5 из старого кода не считается ручным выбором', () => {
  assert.ok(/function isLegacyDefaultMarkup/.test(src), 'нет предиката isLegacyDefaultMarkup');
  assert.ok(/isLegacyDefaultMarkup\(rawParams\)/.test(src), 'предикат не используется в hasExplicit');
});

check('явный выбор 1.5 (markup_chosen) уважается', () => {
  assert.ok(/markup_chosen/.test(src), 'нет флага ручного выбора markup_chosen');
});

check('ступень не ставит замок — цена пересчитается при новой себестоимости', () => {
  assert.ok(/if \(hasExplicit\) est\.params\.markup_locked = 1/.test(src),
    'замок ставится безусловно — наценка застынет');
});

check('модалка помечает ручной выбор наценки', () => {
  const modal = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_calc_modal.js'), 'utf8'
  );
  assert.ok(/markup_chosen = 1/.test(modal), 'модалка не ставит флаг выбора наценки');
});

const failed = results.filter((r) => !r.ok);
console.log('');
console.log('итог: ' + (results.length - failed.length) + ' PASS, ' + failed.length + ' FAIL');
process.exit(failed.length ? 1 : 0);
