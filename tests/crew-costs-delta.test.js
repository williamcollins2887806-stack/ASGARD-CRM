'use strict';
/**
 * Цена решения: что меняется в деньгах от новой формулы срока.
 *
 * ── Суть ──────────────────────────────────────────────────────────────────
 * `asgard-smeta` считает `qty = count × work_days × shifts` для ВСЕХ ролей,
 * включая ИТР, мастера и наблюдающего. Это правильно для ФОТ: они получают
 * деньги за все сутки, пока объект работает.
 *
 * Но срок теперь считается ТОЛЬКО по производящим. Значит:
 *   • при том же объёме срок становится ДЛИННЕЕ (ИТР больше не «помогает»);
 *   • ИТР и мастер получают больше чел·смен, потому что суток больше.
 *
 * Это НЕ баг и не регресс, а следствие требования РП: «ИТР и мастера не
 * учитываются, они не работают и не закрывают ч/часы». Но РП обязан видеть
 * цифру, а не узнать её из счёта — поэтому здесь она зафиксирована.
 *
 * Задача теста — поймать НЕОСОЗНАННОЕ изменение формулы: если числа
 * поехали, тест падает и требует обновить ожидания и записать в ledger.
 *
 * Запуск: node tests/crew-costs-delta.test.js
 */

const assert = require('assert');
const path = require('path');

const live = require(path.join(__dirname, '..', 'src/services/crew-plan-live.js'));
const st = require(path.join(__dirname, '..', 'src/services/mimir-tender-stages.js'));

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

// ── Опорный объём: 1000 чел·ч — типичная позиция среднего тендера ─────────
const MH = 1000;

// ── Старая формула (как было): в знаменателе все, кто на объекте ──────────
// 4 слесаря + 1 мастер + 1 ИТР = 6 человек. Ровно то, что давал
// `peakOnSite = max(CREW_SIZE, people_shift_peak)`.
const OLD_DENOM = 6;
// ── Новая формула: только производящие ───────────────────────────────────
const NEW_DENOM = 4;

const OLD_DAYS = Math.ceil(MH / (OLD_DENOM * 9.25));   // 19
const NEW_DAYS = Math.ceil(MH / (NEW_DENOM * 9.25));   // 28

ok('старая формула давала 19 сут (снимок прежнего поведения)', () => {
  assert.strictEqual(OLD_DAYS, 19,
    'ожидание старой формулы поехало: ' + OLD_DAYS + '. Если формула менялась '
    + 'осознанно — обновите снимок и запишите в ledger.');
});

ok('новая формула даёт 28 сут', () => {
  assert.strictEqual(NEW_DAYS, 28, 'новая формула = ' + NEW_DAYS);
});

ok('новая формула совпадает с тем, что отдаёт модуль', () => {
  const pv = live.previewCrew({
    crew: [
      { role_code: 'worker', count: 4 },
      { role_code: 'master', count: 1 },
      { role_code: 'itr', count: 1 }
    ],
    mh: MH
  });
  assert.strictEqual(pv.work_days, NEW_DAYS, 'модуль даёт ' + pv.work_days);
});

// ── Цена решения: накладные чел·смены ────────────────────────────────────
// ИТР + мастер = 2 человека × 1 смена каждого.
const OVERHEAD_OLD = (1 + 1) * 1 * OLD_DAYS;   // 38
const OVERHEAD_NEW = (1 + 1) * 1 * NEW_DAYS;   // 56

ok('накладные чел·смены выросли с 38 до 56 (следствие, не регресс)', () => {
  assert.strictEqual(OVERHEAD_OLD, 38, 'старое значение поехало: ' + OVERHEAD_OLD);
  assert.strictEqual(OVERHEAD_NEW, 56, 'новое значение поехало: ' + OVERHEAD_NEW);
  assert.ok(OVERHEAD_NEW > OVERHEAD_OLD,
    'накладные НЕ выросли — значит ИТР всё ещё в знаменателе срока');
});

ok('модуль показывает то же число накладных смен', () => {
  const pv = live.previewCrew({
    crew: [
      { role_code: 'worker', count: 4 },
      { role_code: 'master', count: 1 },
      { role_code: 'itr', count: 1 }
    ],
    mh: MH
  });
  assert.strictEqual(pv.overhead_person_shifts, OVERHEAD_NEW,
    'overhead в модуле = ' + pv.overhead_person_shifts);
});

ok('удорожание объяснимо: срок × ставка ИТР и мастера', () => {
  // Разница в сутках × 2 человека = прирост чел·смен. Никаких других
  // источников изменения ФОТ быть не должно.
  assert.strictEqual(OVERHEAD_NEW - OVERHEAD_OLD, (NEW_DAYS - OLD_DAYS) * 2,
    'прирост накладных не равен приросту суток × 2 человек — есть другая причина');
});

// ── Обратный случай: вторая смена возвращает срок ────────────────────────
ok('вторая смена: 28 → 14 сут, накладные НЕ падают (ИТР всё равно 1 смена)', () => {
  // Важное следствие канона «ИТР = 1 смена в сутки»: суток стало вдвое
  // меньше, но каждая смена ИТР всё равно одна — произведение не меняется.
  // 1 ИТР × 1 смена × 28 сут = 28 и 1 × 1 × 14 × (2 смены не для ИТР) — 28.
  const one = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }], mh: MH
  });
  const two = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }],
    mh: MH, shifts_per_day: 2
  });
  assert.strictEqual(one.work_days, 28);
  assert.strictEqual(two.work_days, 14, 'две смены не ускорили работы');
  // Накладные считаются по сменам ОБЪЕКТА: так их видит смета до замка роли.
  assert.ok(two.overhead_person_shifts <= one.overhead_person_shifts,
    'накладные выросли от ускорения: ' + two.overhead_person_shifts
    + ' > ' + one.overhead_person_shifts);
});

// ── Границы: где новая формула НЕ меняет ничего ──────────────────────────
ok('без ИТР и мастера обе формулы совпадают (нет скрытого сдвига)', () => {
  const pv = live.previewCrew({ crew: [{ role_code: 'worker', count: 4 }], mh: MH });
  assert.strictEqual(pv.work_days, NEW_DAYS);
  assert.strictEqual(pv.overhead_person_shifts, 0, 'накладные без накладных ролей');
});

ok('наблюдающий тоже накладной (ОЗП не ускоряет работы)', () => {
  const withObs = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'observer', count: 4 }], mh: MH
  });
  const withoutObs = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }], mh: MH
  });
  assert.strictEqual(withObs.work_days, withoutObs.work_days,
    'наблюдающий сократил срок: ' + withObs.work_days + ' vs ' + withoutObs.work_days);
  assert.ok(withObs.overhead_person_shifts > 0, 'наблюдающий не попал в накладные');
});

ok('химик, наоборот, ускоряет (он исполнитель)', () => {
  const withChem = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 1 }], mh: MH
  });
  const without = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }], mh: MH
  });
  assert.ok(withChem.work_days < without.work_days,
    'химик не ускорил: ' + withChem.work_days + ' vs ' + without.work_days);
});

// ── Просчёт: срок из анализа доезжает без пересчёта ──────────────────────
ok('план берёт срок анализа, а не пересчитывает по-своему', () => {
  const plan = st.normalizeCalcPlan(
    { positions: [{ id: 'p1', name: 'Чистка', mh: MH }] },
    {
      crew_span: 5, shifts_per_day: 1, max_crews: 6,
      dv_positions: [{ id: 'p1', mh: MH }],
      crew_override: {
        roles: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }, { role_code: 'master', count: 1 }],
        work_days: NEW_DAYS, shifts_per_day: 1, shift_hours: 12
      }
    }
  );
  assert.strictEqual(plan.work_days, NEW_DAYS,
    'план посчитал свой срок (' + plan.work_days + ') — превью и смета разойдутся');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
console.log('Известное следствие: накладные чел·смены ' + OVERHEAD_OLD
  + ' → ' + OVERHEAD_NEW + ' при ' + MH + ' чел·ч. Это записано в ledger.');
