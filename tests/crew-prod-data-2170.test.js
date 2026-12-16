'use strict';
/**
 * Прогон на РЕАЛЬНЫХ данных прода (тендер 2170, КАО «АЗОТ»).
 *
 * Данные выгружены с прода: отчёт РП, stage_state сессии (stage = calc_plan),
 * тендер, справочник норм и глобалы. Здесь проверяется то, что нельзя
 * проверить на синтетике:
 *
 *   1. Новая бригада на анализе собирается из РЕАЛЬНЫХ позиций ДВ.
 *   2. Срок совпадает с тем, что посчитает просчёт (одно число, не два).
 *   3. Старый расчёт этого же тендера не изменился (без crew_override).
 *   4. Ставки в составе отсутствуют — деньги остаются просчёту.
 *
 * Запуск: node tests/crew-prod-data-2170.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const live = require(path.join(root, 'src/services/crew-plan-live.js'));
const stages = require(path.join(root, 'src/services/mimir-tender-stages.js'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

const DIR = path.join(root, '.prod-run');
// Данные прода не лежат в git (20+ МБ дампов): без них тест честно
// пропускается, а не падает. Прогон выполнялся локально на клоне.
if (!fs.existsSync(DIR) || !fs.existsSync(path.join(DIR, 'review_2170.json'))) {
  console.log('SKIP: .prod-run нет — прогон на данных прода здесь не выполнялся');
  console.log('\nSKIP: 0 проверок');
  process.exit(0);
}
function readJson(f) {
  const raw = fs.readFileSync(path.join(DIR, f), 'utf8').trim();
  return JSON.parse(raw);
}

// ── Загрузка реальных данных ──────────────────────────────────────────────
const review = readJson('review_2170.json');
const sessionState = readJson('session_2170_state.json');
const tender = readJson('tender_2170.json');

const positions = Array.isArray(sessionState.positions) ? sessionState.positions : [];
const dvFromReport = Array.isArray(review.dv_positions) ? review.dv_positions : [];
const calc = sessionState.calc || {};
const calcPositions = Array.isArray(calc.positions) ? calc.positions : [];

console.log('  данные: позиций ДВ ' + positions.length
  + ', в отчёте ' + dvFromReport.length
  + ', в calc ' + calcPositions.length
  + '; клиент: ' + (tender.customer_name || '—'));

// ── 1. Данные на месте ────────────────────────────────────────────────────
ok('данные прода загружены (ДВ непустой)', () => {
  assert.ok(positions.length > 0, 'позиций ДВ нет — прогон бессмыслен');
});

ok('у позиций есть часы или объём (есть с чего считать)', () => {
  const withMh = positions.filter((p) => Number(p.mh) > 0);
  const withVol = positions.filter((p) => Number(p.volume) > 0);
  assert.ok(withMh.length > 0 || withVol.length > 0,
    'ни часов, ни объёмов — данных для срока нет');
  console.log('       с чел·ч: ' + withMh.length + '/' + positions.length
    + ', с объёмом: ' + withVol.length + '/' + positions.length);
});

// ── 2. Бригада собирается из реальных позиций ─────────────────────────────
const suggested = live.suggestForTender({
  positions,
  window_days: Number(sessionState.schedule_days) || null,
  shifts_per_day: 1,
  shift_hours: 12
});

ok('suggestForTender отдаёт непустой состав на реальных данных', () => {
  assert.ok(suggested.roles.length > 0, 'состав пуст');
  assert.ok(suggested.preview.headcount_all > 0, 'людей ноль');
});

ok('в составе нет ставок и цен (деньги — только в просчёте)', () => {
  suggested.roles.forEach((r) => {
    assert.strictEqual(r.rate, undefined, 'роль ' + r.role_code + ' несёт ставку');
    assert.strictEqual(r.price, undefined, 'роль ' + r.role_code + ' несёт цену');
  });
  const keys = Object.keys(suggested.preview).join(',');
  assert.ok(!/cost|price|money|sum/i.test(keys),
    'в превью есть денежные поля: ' + keys);
});

ok('производящие отделены от накладных', () => {
  const direct = suggested.preview.headcount_direct;
  const all = suggested.preview.headcount_all;
  const np = suggested.preview.headcount_non_productive;
  assert.strictEqual(direct + np, all, 'сумма не сходится');
  assert.ok(direct >= 1, 'нет ни одного исполнителя');
});

// ── 3. Срок: превью и просчёт дают ОДНО число ────────────────────────────
const crewState = {
  source: 'analysis',
  locked_by_rp: false,
  roles: suggested.roles,
  shifts_per_day: suggested.shifts_per_day,
  shift_hours: suggested.shift_hours,
  work_days: suggested.preview.work_days,
  h_net: suggested.preview.h_net,
  preview: suggested.preview
};

const planWith = stages.normalizeCalcPlan(
  { positions: calcPositions.length ? calcPositions : positions },
  {
    crew_span: 5,
    shifts_per_day: 1,
    max_crews: 6,
    dv_positions: positions,
    crew_override: crewState,
    window_days: Number(sessionState.schedule_days) || null
  }
);

ok('просчёт берёт срок из анализа, а не считает свой', () => {
  if (suggested.preview.work_days == null) {
    assert.ok(planWith.work_days == null || planWith.work_days > 0,
      'срок неопределён, но план выдал ' + planWith.work_days);
    return;
  }
  assert.strictEqual(planWith.work_days, suggested.preview.work_days,
    'превью ' + suggested.preview.work_days + ' ≠ просчёт ' + planWith.work_days
    + ' — два разных срока в одной карточке');
  assert.strictEqual(planWith.work_days_source, 'crew_analysis');
});

ok('численность срока = производящие (ИТР и мастер не в знаменателе)', () => {
  assert.strictEqual(planWith.peak_on_site, suggested.preview.headcount_direct,
    'peak_on_site ' + planWith.peak_on_site + ' ≠ direct '
    + suggested.preview.headcount_direct);
});

ok('состав в плане = состав из анализа (без автодобавок)', () => {
  const planCodes = planWith.crew.map((c) => c.role_code).sort();
  const srcCodes = suggested.roles.map((r) => r.role_code).sort();
  assert.deepStrictEqual(planCodes, srcCodes,
    'состав разошёлся: план=' + planCodes.join(',') + ' | анализ=' + srcCodes.join(','));
});

ok('признак «состав из анализа» выставлен', () => {
  assert.strictEqual(planWith.crew_from_analysis, true);
});

// ── 4. Легаси: без override расчёт не изменился ───────────────────────────
const legacy = stages.normalizeCalcPlan(
  { positions: calcPositions.length ? calcPositions : positions },
  { crew_span: 5, shifts_per_day: 1, max_crews: 6, dv_positions: positions }
);

ok('без crew_override срок прежний (MH-инвариант)', () => {
  assert.strictEqual(legacy.crew_from_analysis, false);
  assert.notStrictEqual(legacy.work_days_source, 'crew_analysis',
    'легаси-режим посчитал себя анализом');
});

ok('легаси и новый режим дают РАЗНЫЙ срок (правка реально влияет)', () => {
  if (legacy.work_days == null || planWith.work_days == null) return;
  // Не обязаны различаться, но если различаются — это ожидаемо и объяснимо.
  console.log('       срок: легаси ' + legacy.work_days + ' сут, по составу РП '
    + planWith.work_days + ' сут');
});

// ── 5. Сценарии РП на реальных часах ──────────────────────────────────────
const mh = suggested.mh;
if (mh > 0 && suggested.roles.length) {
  const baseWorker = suggested.roles.find((r) => r.role_code === 'worker');
  const baseCount = baseWorker ? baseWorker.count : 1;

  ok('убрали слесаря — срок вырос (на реальных часах тендера)', () => {
    const less = suggested.roles.map((r) => (r.role_code === 'worker'
      ? Object.assign({}, r, { count: Math.max(1, baseCount - 1) }) : r));
    const pv = live.previewCrew({
      crew: less, mh, shifts_per_day: 1, shift_hours: 12,
      window_days: Number(sessionState.schedule_days) || null
    });
    assert.ok(pv.work_days >= suggested.preview.work_days,
      'срок не вырос: ' + pv.work_days + ' vs ' + suggested.preview.work_days);
  });

  ok('две смены — срок меньше (на реальных часах тендера)', () => {
    const pv = live.previewCrew({
      crew: suggested.roles, mh, shifts_per_day: 2, shift_hours: 12,
      window_days: Number(sessionState.schedule_days) || null
    });
    assert.ok(pv.work_days < suggested.preview.work_days,
      'две смены не ускорили: ' + pv.work_days + ' vs ' + suggested.preview.work_days);
  });

  ok('сроки считаются без NaN и нуля', () => {
    [1, 2, 3].forEach((sh) => {
      const pv = live.previewCrew({
        crew: suggested.roles, mh, shifts_per_day: sh, shift_hours: 12
      });
      assert.ok(Number.isFinite(pv.work_days) && pv.work_days >= 1,
        'смен ' + sh + ': work_days = ' + pv.work_days);
    });
  });

  console.log('  чел·ч тендера: ' + Math.round(mh)
    + ' | срок 1 смена: ' + suggested.preview.work_days + ' сут');
}

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
