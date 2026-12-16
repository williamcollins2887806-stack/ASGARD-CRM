'use strict';
/**
 * Бригада на этапе анализа: арифметика срока и людей.
 *
 * ── Что проверяется ───────────────────────────────────────────────────────
 *  1. Чел·часы закрывают ТОЛЬКО производящие роли. ИТР, мастер, наблюдающий
 *     в знаменатель срока не входят — иначе «10 человек» дают срок вдвое
 *     короче реального.
 *  2. Срок считается по ПРОИЗВОДИТЕЛЬНЫМ часам смены (9.25 при 12 ч и
 *     165 мин потерь), а не по 12 — иначе обещаем на 30 % меньше.
 *  3. Окно договора даёт вердикт «успеваем / нет» и число нужных людей.
 *  4. Правка состава сразу меняет срок: убрал слесаря — стало дольше,
 *     включил вторую смену — вдвое быстрее.
 *
 * Запуск: node tests/crew-analysis-preview.test.js
 */

const assert = require('assert');
const path = require('path');

const live = require(path.join(__dirname, '..', 'src/services/crew-plan-live.js'));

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

// Опорная точка: 12-часовая смена, 165 минут потерь → 9.25 производительных.
const H_NET = 9.25;

// ── 1. Состав и классификация ролей ───────────────────────────────────────
ok('производящие роли опознаны', () => {
  assert.deepStrictEqual(live.DIRECT_ROLES.sort(),
    ['assembler', 'chemist', 'insulator', 'welder', 'worker'].sort());
});

ok('ИТР, мастер, наблюдающий — НЕ производящие', () => {
  ['itr', 'master', 'observer', 'safety', 'pto', 'driver'].forEach((c) => {
    assert.strictEqual(live.isDirect(c), false, c + ' не должен закрывать часы');
  });
});

ok('химик — производящий: промывка реагентами это его работа', () => {
  assert.strictEqual(live.isDirect('chemist'), true);
});

ok('неизвестная роль не закрывает часы', () => {
  assert.strictEqual(live.isDirect('some_new_role'), false);
});

// ── 2. Срок от производящих ───────────────────────────────────────────────
ok('1000 чел·ч, 4 слесаря, 1 смена → 28 сут', () => {
  const r = live.previewCrew({ crew: [{ role_code: 'worker', count: 4 }], mh: 1000 });
  assert.strictEqual(r.work_days, 28, 'work_days = ' + r.work_days);
  assert.strictEqual(r.headcount_direct, 4);
  assert.strictEqual(r.h_net, H_NET, 'h_net = ' + r.h_net);
});

ok('убрали слесаря (3) → 37 сут: объём тот же, людей меньше', () => {
  const r = live.previewCrew({ crew: [{ role_code: 'worker', count: 3 }], mh: 1000 });
  assert.strictEqual(r.work_days, 37, 'work_days = ' + r.work_days);
});

ok('вторая смена при 4 слесарях → 14 сут, численность не выросла', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }], mh: 1000, shifts_per_day: 2
  });
  assert.strictEqual(r.work_days, 14, 'work_days = ' + r.work_days);
  assert.strictEqual(r.headcount_direct, 4, 'людей должно остаться 4');
});

ok('добавили химика → 5 производящих, срок 22 сут', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 1 }], mh: 1000
  });
  assert.strictEqual(r.headcount_direct, 5);
  assert.strictEqual(r.work_days, 22, 'work_days = ' + r.work_days);
});

// ── 3. Главный инвариант: накладные роли не сокращают срок ────────────────
ok('ИТР + мастер + 4 наблюдающих НЕ сокращают срок (28, а не 11)', () => {
  const r = live.previewCrew({
    crew: [
      { role_code: 'worker', count: 4 },
      { role_code: 'itr', count: 1 },
      { role_code: 'master', count: 1 },
      { role_code: 'observer', count: 4 }
    ],
    mh: 1000
  });
  assert.strictEqual(r.headcount_direct, 4, 'производящих должно быть 4');
  assert.strictEqual(r.headcount_all, 10, 'всего на объекте 10');
  assert.strictEqual(r.work_days, 28,
    'срок не должен зависеть от ИТР/мастера/наблюдающего: ' + r.work_days);
});

ok('накладные чел·смены посчитаны и видны (6 × 1 × 28 = 168)', () => {
  const r = live.previewCrew({
    crew: [
      { role_code: 'worker', count: 4 },
      { role_code: 'itr', count: 1 },
      { role_code: 'master', count: 1 },
      { role_code: 'observer', count: 4 }
    ],
    mh: 1000
  });
  assert.strictEqual(r.headcount_non_productive, 6, 'накладных должно быть 6');
  assert.strictEqual(r.overhead_person_shifts, 168,
    'overhead = ' + r.overhead_person_shifts);
});

ok('предупреждение объясняет, что ИТР часы не закрывает', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }], mh: 1000
  });
  assert.ok(r.warnings.some((w) => /не закрывают/.test(w)),
    'нет пояснения: ' + JSON.stringify(r.warnings));
});

// ── 4. Окно договора ──────────────────────────────────────────────────────
ok('окно 20 сут при 3 слесарях: не успеваем, нужно 6 человек', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 3 }], mh: 1000, window_days: 20,
    // Дорога обнулена: проверяется чистая арифметика окна, без вычета
    // логистики. С дорогой по умолчанию (2+4 дня) окно под работу — 8 сут,
    // и нужно было бы 10 человек: это отдельная проверка ниже.
    road_days: 0, mob_days: 0
  });
  assert.strictEqual(r.fits_window, false);
  assert.strictEqual(r.needed_people, 6, 'нужно людей: ' + r.needed_people);
  assert.ok(r.warnings.some((w) => /не успевает/.test(w)), 'нет предупреждения о сроке');
});

ok('окно 40 сут при 3 слесарях: успеваем', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 3 }], mh: 1000, window_days: 40,
    road_days: 0, mob_days: 0
  });
  assert.strictEqual(r.fits_window, true);
  assert.strictEqual(r.needed_people, null, 'подсказка не нужна, когда влезаем');
});

ok('без окна вердикт не выдумывается (fits = null)', () => {
  const r = live.previewCrew({ crew: [{ role_code: 'worker', count: 4 }], mh: 1000 });
  assert.strictEqual(r.fits_window, null);
  assert.strictEqual(r.needed_people, null);
});

// ── 5. Краевые случаи: не делим на ноль и не врём ─────────────────────────
ok('mh = 0 → срока нет, есть предупреждение', () => {
  const r = live.previewCrew({ crew: [{ role_code: 'worker', count: 4 }], mh: 0 });
  assert.strictEqual(r.work_days, null);
  assert.ok(r.warnings.length > 0);
});

ok('одни ИТР без исполнителей → срока нет', () => {
  const r = live.previewCrew({ crew: [{ role_code: 'itr', count: 3 }], mh: 1000 });
  assert.strictEqual(r.work_days, null);
  assert.strictEqual(r.headcount_direct, 0);
  assert.ok(r.warnings.some((w) => /нет исполнителей/.test(w)), JSON.stringify(r.warnings));
});

ok('пустой состав → срока нет, без исключения', () => {
  const r = live.previewCrew({ crew: [], mh: 1000 });
  assert.strictEqual(r.work_days, null);
  assert.strictEqual(r.headcount_all, 0);
});

ok('роль с count = 0 не считается', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 0 }], mh: 1000
  });
  assert.strictEqual(r.headcount_direct, 4);
  assert.strictEqual(r.work_days, 28);
});

ok('одна роль двумя строками суммируется', () => {
  const r = live.previewCrew({
    crew: [{ role_code: 'worker', count: 2 }, { role_code: 'worker', count: 2 }], mh: 1000
  });
  assert.strictEqual(r.headcount_direct, 4, 'две строки слесарей = 4 человека');
  assert.strictEqual(r.work_days, 28);
});

// ── 6. Стартовый состав (то, что «накидывает» Мимир) ──────────────────────
ok('suggestForTender: состав от объёма и окна, без ставок', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 600 }, { mh: 400 }],
    window_days: 20,
    shifts_per_day: 1
  });
  assert.strictEqual(s.mh, 1000);
  assert.strictEqual(s.source, 'analysis');
  const worker = s.roles.find((r) => r.role_code === 'worker');
  assert.strictEqual(worker.count, 6, 'исполнителей нужно 6: ' + worker.count);
  // Ни одной денежной цифры в составе.
  assert.ok(s.roles.every((r) => r.rate == null && r.price == null),
    'в составе не должно быть ставок');
});

ok('suggestForTender: ИТР один, мастер по звену 5', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 1000 }], window_days: 20, shifts_per_day: 1, crew_span: 5
  });
  const itr = s.roles.filter((r) => r.role_code === 'itr');
  assert.strictEqual(itr.length, 1, 'ИТР должен быть один');
  assert.strictEqual(itr[0].count, 1);
  const master = s.roles.find((r) => r.role_code === 'master');
  assert.ok(master.count >= 1, 'мастер обязателен');
});

ok('suggestForTender: химия добавляет химика', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 500 }], window_days: 20, hazard: ['chem']
  });
  assert.ok(s.roles.some((r) => r.role_code === 'chemist'), 'химик не добавлен');
});

ok('suggestForTender: работа внутри аппарата — наблюдающий 1:1', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 1000 }], window_days: 20, work_scope: 'inside'
  });
  const worker = s.roles.find((r) => r.role_code === 'worker');
  const obs = s.roles.find((r) => r.role_code === 'observer');
  assert.ok(obs, 'наблюдающий не добавлен');
  assert.strictEqual(obs.count, worker.count, 'наблюдающий 1:1 к исполнителям (902н)');
});

ok('suggestForTender: газоопасные дают специалиста ОТ', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 500 }], window_days: 20, hazard: ['gas']
  });
  assert.ok(s.roles.some((r) => r.role_code === 'safety'), 'специалист ОТ не добавлен');
});

ok('suggestForTender: позиции без mh не выдумывают часы', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 0 }, { mh: null }, { name: 'без нормы' }], window_days: 20
  });
  assert.strictEqual(s.mh, 0);
  assert.strictEqual(s.positions_with_mh, 0);
  assert.strictEqual(s.positions_total, 3);
});

// ── Потолок состава: из бригад, а не константа (найдено на проде 19.11) ───
// Тендер 2138: 169 372 чел·ч за год. Нужно 51 человек. При жёстком кэпе 30
// состав обрезался и вердикт врал «не успеваем» (611 сут вместо 360).
ok('крупный контракт: состав не режется константой 30', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 169372 }], window_days: 365, shifts_per_day: 1, shift_hours: 12,
    // Один заезд, без логистики — проверяется только потолок состава.
    trips: 1, road_days: 0, mob_days: 0
  });
  assert.ok(s.preview.headcount_direct > 30,
    'состав обрезан до ' + s.preview.headcount_direct + ' — вердикт будет ложным');
  assert.strictEqual(s.preview.fits_window, true,
    'годовой контракт должен укладываться: ' + s.preview.work_days + ' сут');
});

ok('потолок состава выводится из max_crews × звено', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 500000 }], window_days: 30, shifts_per_day: 1,
    max_crews: 24, crew_span: 5
  });
  assert.strictEqual(s.preview.headcount_direct, 120,
    'потолок 24 × 5 = 120, получено ' + s.preview.headcount_direct);
});

ok('явный max_people главнее расчётного потолка', () => {
  const s = live.suggestForTender({
    positions: [{ mh: 500000 }], window_days: 30, max_people: 40
  });
  assert.strictEqual(s.preview.headcount_direct, 40);
});

ok('suggestForTender: смена 2 сокращает потребность в людях при том же окне', () => {
  // Логика стартового состава — «уложиться в окно». Поэтому вторая смена
  // не сокращает срок (он и так равен окну), а снижает число исполнителей:
  // те же часы закрывает меньше людей за больший суточный фонд.
  const one = live.suggestForTender({ positions: [{ mh: 1000 }], window_days: 20, shifts_per_day: 1, road_days: 0, mob_days: 0 });
  const two = live.suggestForTender({ positions: [{ mh: 1000 }], window_days: 20, shifts_per_day: 2 });
  const oneWorkers = one.roles.find((r) => r.role_code === 'worker').count;
  const twoWorkers = two.roles.find((r) => r.role_code === 'worker').count;
  assert.ok(twoWorkers < oneWorkers,
    'две смены должны требовать меньше людей: ' + oneWorkers + ' → ' + twoWorkers);
  assert.ok(two.preview.work_days <= 20 && one.preview.work_days <= 20,
    'оба варианта должны укладываться в окно');
});

// ── 7. Сортировка ролей для интерфейса ────────────────────────────────────
ok('исполнители показываются первыми, накладные — после', () => {
  const sorted = live.sortedRoles([
    { role_code: 'itr' }, { role_code: 'observer' }, { role_code: 'worker' }
  ]);
  assert.strictEqual(sorted[0].role_code, 'worker', 'слесарь должен быть первым');
  assert.strictEqual(sorted[sorted.length - 1].role_code, 'observer');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
