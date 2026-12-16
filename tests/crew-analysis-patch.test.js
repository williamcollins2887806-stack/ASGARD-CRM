'use strict';
/**
 * Правка бригады на анализе: сохранение, валидация, идемпотентность.
 *
 * ── Что проверяется ───────────────────────────────────────────────────────
 *  1. `applyCrewPatch` меняет ТОЛЬКО `crew` — позиции и прочее состояние
 *     не затираются (фронт присылает состав, а не весь stage_state).
 *  2. ИТР и специалист ОТ всегда на одну смену: иначе ИТР «задваивается»
 *     в ФОТ при двух-трёхсменном режиме.
 *  3. Роль не из справочника не попадает в состав — смета её молча
 *     отбросит, и человек исчезнет из бригады без объяснения.
 *  4. Ручная правка ставит `locked_by_rp` — автоподбор её не перезапишет.
 *  5. Повторное применение того же состава не меняет результат.
 *
 * Запуск: node tests/crew-analysis-patch.test.js
 */

const assert = require('assert');
const path = require('path');

const st = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages.js'));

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
function rejects(fn, re, msg) {
  try {
    fn();
  } catch (e) {
    if (re && !re.test(e.message)) throw new Error((msg || '') + ' не то сообщение: ' + e.message);
    return e;
  }
  throw new Error(msg || 'ожидалось исключение, но его нет');
}

const BASE = {
  positions: [
    { id: 'p1', name: 'Чистка', mh: 600, volume: 100, unit: 'м2', category_code: 'tubes' },
    { id: 'p2', name: 'Промывка', mh: 400, volume: 50, unit: 'м3', category_code: 'chem' }
  ],
  schedule_days: 20,
  mtr_suggestions: [{ name: 'Вода', qty: 40, unit: 'м3' }]
};

// ── 1. Состав задан вручную ───────────────────────────────────────────────
ok('состав из патча применён', () => {
  const r = st.applyCrewPatch(BASE, {
    roles: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }]
  });
  assert.strictEqual(r.state.crew.roles.length, 2);
  assert.strictEqual(r.state.crew.roles[0].role_code, 'worker');
  assert.strictEqual(r.state.crew.roles[0].count, 4);
});

ok('срок посчитан по новым людям и окну', () => {
  const r = st.applyCrewPatch(BASE, {
    roles: [{ role_code: 'worker', count: 4 }]
  });
  // 1000 чел·ч / (4 × 1 × 9.25) = 27.03 → 28 сут
  assert.strictEqual(r.state.crew.work_days, 28, 'work_days = ' + r.state.crew.work_days);
  assert.strictEqual(r.preview.fits_window, false, 'в окно 20 сут не влезаем');
  // Дорога и мобилизация по умолчанию (2 + 4 = 8 сут) съедают часть окна:
  // под работу остаётся 12 сут, значит нужно 10 человек, а не 6.
  assert.strictEqual(r.preview.needed_people, 10,
    'нужно людей: ' + r.preview.needed_people);
});

ok('правка ставит locked_by_rp и source = rp', () => {
  const r = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 3 }] });
  assert.strictEqual(r.state.crew.locked_by_rp, true, 'автоподбор перезапишет правку');
  assert.strictEqual(r.state.crew.source, 'rp');
});

ok('позиции и МТР не затёрты правкой бригады', () => {
  const r = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 3 }] });
  assert.strictEqual(r.state.positions.length, 2, 'позиции потеряны');
  assert.strictEqual(r.state.mtr_suggestions.length, 1, 'МТР потерян');
  assert.strictEqual(r.state.schedule_days, 20, 'окно потеряно');
});

// ── 2. ИТР и ОТ — всегда одна смена ───────────────────────────────────────
ok('ИТР при двух сменах остаётся на одной', () => {
  const r = st.applyCrewPatch(BASE, {
    shifts_per_day: 2,
    roles: [{ role_code: 'worker', count: 4, shifts_per_day: 2 }, { role_code: 'itr', count: 1, shifts_per_day: 2 }]
  });
  const itr = r.state.crew.roles.find((x) => x.role_code === 'itr');
  assert.strictEqual(itr.shifts_per_day, 1, 'ИТР получил 2 смены — ФОТ задвоится');
  assert.strictEqual(itr.shifts_locked, true);
  const worker = r.state.crew.roles.find((x) => x.role_code === 'worker');
  assert.strictEqual(worker.shifts_per_day, 2, 'слесарю смены должны остаться');
});

ok('специалист ОТ тоже залочен на одну смену', () => {
  const r = st.applyCrewPatch(BASE, {
    shifts_per_day: 3,
    roles: [{ role_code: 'worker', count: 4 }, { role_code: 'safety', count: 1, shifts_per_day: 3 }]
  });
  const safety = r.state.crew.roles.find((x) => x.role_code === 'safety');
  assert.strictEqual(safety.shifts_per_day, 1);
  assert.strictEqual(safety.shifts_locked, true);
});

ok('две смены сокращают срок при том же составе', () => {
  const one = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 4 }] });
  const two = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 4 }], shifts_per_day: 2 });
  assert.strictEqual(one.state.crew.work_days, 28);
  assert.strictEqual(two.state.crew.work_days, 14, 'две смены: ' + two.state.crew.work_days);
});

// ── 3. Валидация ──────────────────────────────────────────────────────────
ok('роль не из справочника не попадает в состав', () => {
  const r = st.applyCrewPatch(BASE, {
    roles: [{ role_code: 'worker', count: 4 }, { role_code: 'пилот', count: 2 }]
  });
  assert.strictEqual(r.state.crew.roles.length, 1, 'выдуманная роль попала в состав');
  assert.ok((r.warnings || []).some((w) => /не из справочника/.test(w)),
    'нет предупреждения о пропущенной роли');
});

ok('count = 0 не создаёт роль', () => {
  const r = st.applyCrewPatch(BASE, {
    roles: [{ role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 0 }]
  });
  assert.strictEqual(r.state.crew.roles.length, 1, 'нулевая роль попала в состав');
});

ok('пустой состав — отказ с понятным текстом', () => {
  rejects(() => st.applyCrewPatch(BASE, { roles: [] }), /состав бригады пуст/,
    'пустой состав должен отклоняться');
});

ok('отказ не портит исходное состояние', () => {
  const before = JSON.parse(JSON.stringify(BASE));
  try { st.applyCrewPatch(BASE, { roles: [] }); } catch (_) { /* ожидаемо */ }
  assert.deepStrictEqual(BASE, before, 'состояние мутировано при отказе');
});

ok('смены ограничены 1..3', () => {
  const r = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 4 }], shifts_per_day: 9 });
  assert.strictEqual(r.state.crew.shifts_per_day, 3, 'смен должно быть не больше 3');
});

// ── 4. Идемпотентность и сброс ────────────────────────────────────────────
ok('повторное применение того же состава — тот же результат', () => {
  const first = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 4 }] });
  const second = st.applyCrewPatch(first.state, { roles: first.state.crew.roles });
  assert.strictEqual(second.state.crew.work_days, first.state.crew.work_days);
  assert.strictEqual(second.state.crew.roles.length, first.state.crew.roles.length);
});

ok('reset снимает замок и возвращает автоподбор', () => {
  const locked = st.applyCrewPatch(BASE, { roles: [{ role_code: 'worker', count: 4 }] });
  const reset = st.applyCrewPatch(locked.state, { reset: true });
  assert.strictEqual(reset.state.crew, null, 'замок не снят');
  assert.deepStrictEqual(reset.state.positions, locked.state.positions, 'позиции при сбросе потеряны');
});

// ── 5. Первая правка без готового состава ─────────────────────────────────
ok('первая правка без состава собирает его по объёму', () => {
  const r = st.applyCrewPatch(BASE, { roles: undefined });
  assert.ok(r.state.crew.roles.length > 0, 'состав не собран');
  const direct = r.preview.headcount_direct;
  assert.ok(direct > 0, 'нет исполнителей в автоподборе');
});

// ── 6. Состояние без бригады остаётся без бригады ─────────────────────────
ok('normalizeState: пустой crew не превращается в бригаду', () => {
  const s = st.normalizeState({ positions: [] });
  assert.strictEqual(s.crew, null, 'пустой объект считается бригадой');
});

ok('normalizeState: crew = {} тоже не бригада', () => {
  const s = st.normalizeState({ positions: [], crew: {} });
  assert.strictEqual(s.crew, null);
});

ok('normalizeState сохраняет заполненную бригаду', () => {
  const s = st.normalizeState({
    positions: [],
    crew: {
      source: 'rp', locked_by_rp: true, shifts_per_day: 2, shift_hours: 12,
      roles: [{ role_code: 'worker', count: 5 }]
    }
  });
  assert.ok(s.crew, 'бригада потеряна нормализацией');
  assert.strictEqual(s.crew.roles[0].count, 5);
  assert.strictEqual(s.crew.shifts_per_day, 2);
});

// ── Окно работ задаётся из карточки бригады (19.11.2026) ──────────────────
// На тендере 2167 вопрос про срок не задавался (gaps = 0), и РП видел
// «окно не задано» без возможности ввести. Теперь поле в блоке бригады.
ok('окно задаётся из патча и сохраняется в состоянии', () => {
  const r = st.applyCrewPatch(
    { positions: [{ id: 'p1', mh: 1000 }] },
    { roles: [{ role_code: 'worker', count: 4 }], window_days: 20, road_days: 0, mob_days: 0 }
  );
  assert.strictEqual(r.state.schedule_days, 20, 'окно не сохранилось в состояние');
  assert.strictEqual(r.state.schedule.source, 'rp', 'источник окна не отмечен как РП');
});

ok('заданное окно сразу даёт вердикт «не успеваем» + число людей', () => {
  const r = st.applyCrewPatch(
    { positions: [{ id: 'p1', mh: 1000 }] },
    { roles: [{ role_code: 'worker', count: 4 }], window_days: 20, road_days: 0, mob_days: 0 }
  );
  assert.strictEqual(r.preview.work_days, 28);
  assert.strictEqual(r.preview.fits_window, false);
  assert.strictEqual(r.preview.needed_people, 6, 'нужно людей: ' + r.preview.needed_people);
});

ok('без окна вердикт не выдумывается', () => {
  const r = st.applyCrewPatch(
    { positions: [{ id: 'p1', mh: 1000 }] },
    { roles: [{ role_code: 'worker', count: 4 }] }
  );
  assert.strictEqual(r.preview.fits_window, null,
    'вердикт выставлен без окна: ' + r.preview.fits_window);
});

ok('окно можно снять обратно', () => {
  const withWin = st.applyCrewPatch(
    { positions: [{ id: 'p1', mh: 1000 }] },
    { roles: [{ role_code: 'worker', count: 4 }], window_days: 20, road_days: 0, mob_days: 0 }
  );
  const cleared = st.applyCrewPatch(withWin.state, { window_days: null });
  assert.strictEqual(cleared.state.schedule_days, null);
  assert.strictEqual(cleared.preview.fits_window, null);
});

ok('окно из состояния читается, если патч его не содержит', () => {
  const first = st.applyCrewPatch(
    { positions: [{ id: 'p1', mh: 1000 }] },
    { roles: [{ role_code: 'worker', count: 4 }], window_days: 30, road_days: 0, mob_days: 0 }
  );
  const second = st.applyCrewPatch(first.state, {
    roles: [{ role_code: 'worker', count: 3 }]
  });
  assert.strictEqual(second.preview.window_days, 30,
    'окно потерялось при правке состава');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
