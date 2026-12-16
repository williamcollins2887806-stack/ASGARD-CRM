'use strict';
/**
 * Правка РП главнее автоподбора бригад.
 *
 * ── Что чинится ───────────────────────────────────────────────────────────
 * Требование РП 18.11.2026: «убираю слесаря — система говорит, что бригада
 * не успеет». Проверка на данных показала: сказать она не могла.
 *
 * `planCrews` при нехватке срока сам считал `C_need` и ставил столько
 * бригад, сколько нужно: `C = Math.min(C_need, cap)`. Нехватка
 * «рассасывалась» автоподбором, `shortfall` оставался null, и вердикт
 * «не успеваем» не показывался НИКОГДА — система молча добавляла людей,
 * которых РП не заказывал.
 *
 * Теперь при `crews_locked: true` состав — закон: C = 1, а нехватка
 * уходит в `shortfall` с текстом. Без флага поведение прежнее.
 *
 * Запуск: node tests/crew-no-autocrews.test.js
 */

const assert = require('assert');
const path = require('path');

const sm = require(path.join(__dirname, '..', 'src', 'services', 'schedule-model.js'));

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

// Вход, на котором автоподбор точно срабатывал: 10 000 ч в окно 10 суток
// требует много бригад по 5 человек.
const HARD = {
  mh: 10000,
  h_net: 9.25,
  crew_size: 5,
  shifts_per_day: 1,
  window_days: 10,
  trips: 1,
  fronts: 6,
  fronts_known: true,
  max_crews: 6
};

// ── 1. Новое поведение: состав залочен ────────────────────────────────────
ok('crews_locked: бригада одна, автоподбора нет', () => {
  const r = sm.planCrews(Object.assign({}, HARD, { crews_locked: true }));
  assert.strictEqual(r.C, 1, 'бригад должно быть 1, а не ' + r.C);
});

ok('crews_locked: нехватка отдана в shortfall с numbers', () => {
  const r = sm.planCrews(Object.assign({}, HARD, { crews_locked: true }));
  assert.ok(r.shortfall, 'shortfall = null — РП не увидит, что не успевает');
  assert.ok(r.shortfall.C_need > 1, 'C_need = ' + r.shortfall.C_need);
  assert.strictEqual(r.shortfall.C_have, 1);
});

ok('crews_locked: текст говорит, что состав задан вручную', () => {
  const r = sm.planCrews(Object.assign({}, HARD, { crews_locked: true }));
  assert.ok(/задан вручную/i.test(r.shortfall.message),
    'сообщение без объяснения: ' + r.shortfall.message);
  assert.ok(/увеличьте бригаду|смен|срок/i.test(r.shortfall.message),
    'сообщение без подсказки, что делать: ' + r.shortfall.message);
});

ok('crews_locked: флаг visible в shortfall (UI различает причины)', () => {
  const r = sm.planCrews(Object.assign({}, HARD, { crews_locked: true }));
  assert.strictEqual(r.shortfall.locked, true);
});

// ── 2. Старое поведение сохранено ─────────────────────────────────────────
ok('без флага: бригад больше одной (прежняя логика)', () => {
  const r = sm.planCrews(HARD);
  assert.ok(r.C > 1, 'старое поведение сломалось: C = ' + r.C);
});

ok('без флага: C_need тот же, что и раньше', () => {
  const locked = sm.planCrews(Object.assign({}, HARD, { crews_locked: true }));
  const free = sm.planCrews(HARD);
  assert.strictEqual(free.C_need, locked.C_need,
    'C_need не должен зависеть от флага: ' + free.C_need + ' vs ' + locked.C_need);
});

// ── 3. Мягкий вход: лочим, но проблем нет ─────────────────────────────────
ok('crews_locked при достаточном окне: shortfall = null', () => {
  const r = sm.planCrews({
    mh: 200, h_net: 9.25, crew_size: 5, shifts_per_day: 1,
    window_days: 60, trips: 1, fronts: 1, fronts_known: true, max_crews: 6,
    crews_locked: true
  });
  assert.strictEqual(r.C, 1);
  assert.strictEqual(r.shortfall, null, 'не должно быть дефицита: ' + JSON.stringify(r.shortfall));
});

// ── 4. resolveSchedule прокидывает флаг ───────────────────────────────────
ok('resolveSchedule: crews_locked доезжает до состава', () => {
  const r = sm.resolveSchedule({
    mh: 10000, shift_hours: 12, shifts_per_day: 1, crew_size: 5,
    window_days: 10, trips: 1, fronts: 6, max_crews: 6, crews_locked: true
  });
  assert.strictEqual(r.crews, 1, 'crews = ' + r.crews);
  assert.ok(r.shortfall, 'shortfall потерялся по пути');
});

ok('resolveSchedule без флага не изменился', () => {
  const r = sm.resolveSchedule({
    mh: 10000, shift_hours: 12, shifts_per_day: 1, crew_size: 5,
    window_days: 10, trips: 1, fronts: 6, max_crews: 6
  });
  assert.ok(r.crews >= 1, 'crews = ' + r.crews);
  assert.ok(r.shortfall == null || r.shortfall.C_need > r.crews,
    'shortfall не должен срабатывать на мягком входе');
});

// ── 5. Окно съедено дорогой: не Infinity и не деление на ноль ─────────────
ok('лочим при окне, съеденном дорогой: без Infinity', () => {
  const r = sm.planCrews({
    mh: 5000, h_net: 9.25, crew_size: 5, shifts_per_day: 1,
    window_days: 10, trips: 4, road_days: 3, mob_days: 2,
    fronts: 2, fronts_known: true, max_crews: 6, crews_locked: true
  });
  assert.ok(Number.isFinite(r.C), 'C = ' + r.C);
  assert.strictEqual(r.C, 1);
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
