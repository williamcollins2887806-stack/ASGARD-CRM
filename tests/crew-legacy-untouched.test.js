'use strict';
/**
 * Старые карточки не должны измениться.
 *
 * ── Зачем этот тест ───────────────────────────────────────────────────────
 * Новая формула срока (только производящие роли) включается наличием
 * `crew_override` с `roles`. Опасность: задеть просчёт, где override нет.
 * Тогда срок поедет, а вместе с ним ФОТ и проживание — на уже посчитанных
 * тендерах, без ведома РП.
 *
 * Здесь golden-фикстура: снимок поведения БЕЗ override. Любое расхождение
 * = FAIL с числами, чтобы было видно, что именно поехало.
 *
 * Запуск: node tests/crew-legacy-untouched.test.js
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

// ── Golden-фикстура: вход, близкий к реальному тендеру ────────────────────
// 1000 чел·ч по двум позициям, штатное звено 5, одна смена.
const DV = [
  { id: 'p1', name: 'Чистка теплообменника', mh: 600, volume: 1342.25, unit: 'м2' },
  { id: 'p2', name: 'Промывка контура', mh: 400, volume: 50, unit: 'м3' }
];
const RAW = {
  positions: [
    { id: 'p1', name: 'Чистка теплообменника', mh: 600 },
    { id: 'p2', name: 'Промывка контура', mh: 400 }
  ]
};
const OPTS = { crew_span: 5, shifts_per_day: 1, max_crews: 6, dv_positions: DV };

const legacy = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS));

// ── 1. Поведение без override зафиксировано ───────────────────────────────
ok('без override: срок из MH-инварианта (22 сут)', () => {
  assert.strictEqual(legacy.work_days, 22,
    'срок изменился: ' + legacy.work_days + ' (ожидалось 22). Если формула '
    + 'поменялась осознанно — обновите golden-значение и объясните в ledger.');
  assert.strictEqual(legacy.work_days_source, 'mh_invariant');
});

ok('без override: состав из автоподбора, ИТР и мастер на месте', () => {
  const codes = legacy.crew.map((c) => c.role_code).sort();
  assert.ok(codes.includes('itr'), 'ИТР пропал из автоподбора');
  assert.ok(codes.includes('master'), 'мастер пропал из автоподбора');
  assert.ok(codes.includes('worker'), 'слесарь пропал из автоподбора');
});

ok('без override: признак анализа выключен', () => {
  assert.strictEqual(legacy.crew_from_analysis, false,
    'план считает себя собранным по анализу, хотя override не передавали');
});

ok('без override: peak_on_site = штатное звено или пик, но не direct-состав', () => {
  assert.ok(Number(legacy.peak_on_site) >= 5,
    'peak_on_site = ' + legacy.peak_on_site + ' — численность просела без override');
});

ok('без override: shortfall не выдумывается на мягком входе', () => {
  assert.ok(legacy.shortfall == null,
    'появился shortfall без override: ' + JSON.stringify(legacy.shortfall));
});

// ── 2. С override поведение ДРУГОЕ и это ожидаемо ─────────────────────────
ok('с override: срок из анализа (28), а не из инварианта', () => {
  const withOv = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      work_days: 28,
      roles: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }],
      shifts_per_day: 1,
      shift_hours: 12
    },
    window_days: 20
  }));
  assert.strictEqual(withOv.work_days, 28, 'срок = ' + withOv.work_days);
  assert.strictEqual(withOv.work_days_source, 'crew_analysis');
});

ok('с override: состав ровно тот, что задал РП', () => {
  const withOv = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      work_days: 28,
      roles: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 }],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }));
  assert.strictEqual(withOv.crew.length, 2, 'состав раздулся: '
    + withOv.crew.map((c) => c.role_code).join(','));
  const codes = withOv.crew.map((c) => c.role_code).sort();
  assert.deepStrictEqual(codes, ['itr', 'worker']);
});

ok('с override: ИТР и мастер НЕ в численности срока', () => {
  const withOv = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      work_days: 28,
      roles: [
        { role_code: 'worker', count: 4 },
        { role_code: 'itr', count: 1 },
        { role_code: 'master', count: 1 },
        { role_code: 'observer', count: 4 }
      ],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }));
  assert.strictEqual(withOv.peak_on_site, 4,
    'в знаменателе срока должны быть только 4 производящих: ' + withOv.peak_on_site);
  assert.strictEqual(withOv.headcount_shift, 4);
});

ok('с override: спецроли не добавляются сверх состава РП', () => {
  // Позиция «внутри аппарата» дала бы наблюдающего от автоподбора.
  const insideRaw = {
    positions: [{ id: 'p1', name: 'Чистка внутри ёмкости', mh: 1000 }]
  };
  const withOv = st.normalizeCalcPlan(insideRaw, Object.assign({}, OPTS, {
    crew_override: {
      work_days: 28,
      roles: [{ role_code: 'worker', count: 4 }],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }));
  assert.strictEqual(withOv.crew.length, 1, 'добавились роли сверх состава РП: '
    + withOv.crew.map((c) => c.role_code + ':' + c.count).join(','));
});

ok('с override без work_days: срок считается из MH и производящих', () => {
  const withOv = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      roles: [{ role_code: 'worker', count: 4 }],
      shifts_per_day: 1,
      shift_hours: 12
    }
  }));
  assert.ok(Number(withOv.work_days) > 0, 'срок не посчитан');
  assert.notStrictEqual(withOv.work_days_source, 'crew_analysis',
    'источник срока врёт: work_days не передан, а source = crew_analysis');
});

// ── 3. Пустой override не включает новый режим ────────────────────────────
ok('crew_override = null: прежнее поведение', () => {
  const r = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, { crew_override: null }));
  assert.strictEqual(r.work_days, legacy.work_days, 'поведение поехало при null');
  assert.strictEqual(r.crew_from_analysis, false);
});

ok('crew_override = {} без roles: прежнее поведение', () => {
  const r = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: { work_days: 99 }
  }));
  assert.strictEqual(r.crew_from_analysis, false,
    'пустой override включил режим анализа');
  assert.notStrictEqual(r.work_days, 99, 'срок взялся из пустого override');
});

// ── 4. Детерминированность: повтор даёт то же ─────────────────────────────
ok('два прогона на одном входе дают одинаковый срок', () => {
  const a = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS));
  const b = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS));
  assert.strictEqual(a.work_days, b.work_days, 'результат нестабилен между вызовами');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
