'use strict';
/**
 * Смета считается при ручном вводе, без Мимира.
 *
 * ── Дефект (19.11.2026) ───────────────────────────────────────────────────
 * `recalcModel()` выходил по `if (!smetaReady) return`, а `smetaReady`
 * ставился только переносом из анализа или кнопкой «начать считать».
 * РП вписывал объёмы руками — цифры не появлялись, и просчёт выглядел
 * сломанным.
 *
 * Проверяем:
 *  1. движок считает смету из пустого состояния с ручными позициями;
 *  2. `work_price` не null и больше нуля;
 *  3. ручная бригада попадает в строку A (ФОТ) ненулевой;
 *  4. заезды дают дорогу и мобилизацию (а не один выезд);
 *  5. UI включает smetaReady при первом осмысленном вводе.
 *
 * Запуск: node tests/manual-smeta-calc.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const smeta = require(path.join(root, 'src/services/asgard-smeta'));

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

// Минимальный вход: то же, что кладёт startSkeleton из ручной карточки.
function seed(over) {
  return Object.assign({
    params: {
      work_days: 30,
      shifts_per_day: 1,
      trip_count: 1,
      road_days: 2,
      mob_days: 4
    },
    crew: [
      { role_code: 'worker', role: 'Слесарь', count: 5 },
      { role_code: 'master', role: 'Мастер', count: 1 }
    ],
    dv_positions: [
      { name: 'Очистка ёмкости', volume: 100, unit: 'м3', mh: 400 }
    ]
  }, over || {});
}

function recalc(input) {
  return smeta.recalcAsgardSmeta(input);
}

// ── 1. Смета считается с нуля ────────────────────────────────────────────
ok('смета считается из ручного ввода', () => {
  const est = recalc(seed());
  assert.ok(est && typeof est === 'object', 'смета не вернулась');
  assert.ok(Array.isArray(est.rows), 'нет строк сметы');
  assert.ok(est.rows.length > 0, 'строки сметы пусты');
});

ok('work_price не null и больше нуля', () => {
  const est = recalc(seed());
  const t = est.totals || {};
  assert.ok(t.price_no_vat != null, 'price_no_vat = null');
  assert.ok(Number(t.price_no_vat) > 0,
    'цена работ нулевая: ' + t.price_no_vat + ' — смета посчиталась пустой');
});

// ── 2. Бригада попадает в ФОТ (строка A) ─────────────────────────────────
ok('ручная бригада даёт ненулевой ФОТ', () => {
  const est = recalc(seed());
  const rows = est.rows || [];
  const fotLines = rows.filter((r) => String(r.section || '') === 'A' && r.kind === 'line');
  assert.ok(fotLines.length > 0, 'строки раздела A не найдены в смете');
  const sum = fotLines.reduce((s, r) => s + (Number(r.sum) || 0), 0);
  assert.ok(sum > 0, 'ФОТ нулевой: бригада не попала в расчёт');
  // Слесарь из ручного состава обязан иметь ненулевую строку.
  const worker = fotLines.find((r) => String(r.crewRole || '') === 'worker');
  assert.ok(worker, 'в разделе A нет строки слесаря — состав не перенёсся');
  assert.ok(Number(worker.qty) > 0, 'количество слесарей нулевое');
});

ok('без бригады ФОТ нулевой — значит бригада реально влияет', () => {
  const withCrew = recalc(seed());
  const noCrew = recalc(seed({ crew: [] }));
  const a = Number((withCrew.totals || {}).price_no_vat) || 0;
  const b = Number((noCrew.totals || {}).price_no_vat) || 0;
  assert.ok(a > b, 'смета с бригадой не дороже сметы без бригады (' + a + ' vs ' + b + ')');
});

// ── 3. Заезды влияют на дорогу ───────────────────────────────────────────
ok('больше заездов — больше цена (дорога и мобилизация)', () => {
  const one = recalc(seed({ params: Object.assign({}, seed().params, { trip_count: 1 }) }));
  const three = recalc(seed({ params: Object.assign({}, seed().params, { trip_count: 3 }) }));
  const a = Number((one.totals || {}).price_no_vat) || 0;
  const b = Number((three.totals || {}).price_no_vat) || 0;
  assert.ok(b > a, 'три заезда не дороже одного (' + b + ' vs ' + a + ') — логистика не считается');
});

// ── 4. UI: smetaReady включается ручным вводом ───────────────────────────
const calcSrc = fs.readFileSync(path.join(root, 'public/assets/js/rp_calc_modal.js'), 'utf8');

ok('dvSave включает smetaReady при осмысленной позиции', () => {
  const i = calcSrc.indexOf('function dvSave(list)');
  assert.ok(i > 0, 'dvSave не найдена');
  const body = calcSrc.slice(i, i + 2200);
  assert.ok(/state\.smetaReady = true/.test(body),
    'ручной ввод не включает смету — цифры не появятся');
  assert.ok(/state\.manualCalc = true/.test(body),
    'не помечается ручной режим расчёта');
});

ok('кнопка «Начать расчёт вручную» на виду', () => {
  assert.ok(/Начать расчёт вручную/.test(calcSrc),
    'подписи ручного старта нет в баннере');
});

ok('startSkeleton переносит ручные данные, а не только флаг', () => {
  const i = calcSrc.indexOf('function startSkeleton()');
  const body = calcSrc.slice(i, i + 2800);
  assert.ok(/dv_positions/.test(body), 'объёмы не переносятся в смету');
  assert.ok(/analysis_crew/.test(body), 'бригада не переносится');
  assert.ok(/visit_plan|visits_work/.test(body), 'заезды не переносятся');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
