'use strict';
/**
 * Дозакрытие прошлого плана «Мимир: разбор документов и МТР».
 *
 * Четыре пункта, которые остались незакрытыми (проверено по коду 18.11.2026):
 *
 *  1. `tech_json.crew` при анализе. В `analyze-job.js` было НОЛЬ вхождений
 *     `tech_json`: вкладка «Бригада и МТР» у ТО пустовала до просчёта.
 *  2. Нейтрализатор при неизвестном объёме падал в 1 кг: `units = 1` давал
 *     правдоподобную, но выдуманную цифру.
 *  3. Правило «оборудование 1:1» действовало молча — `capex_in_cost_pct`
 *     пуст у всех 13 норм, и цену АВД можно было принять за амортизацию.
 *  4. Ручная цена МТР не переживала «Пересчитать всё»: `removed_by_rp`
 *     сохранялся, а введённая РП цена — нет.
 *
 * Запуск: node tests/analyze-dozakrytie.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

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

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ═══ 1. tech_json при анализе ═════════════════════════════════════════════
const JOB = read('src/services/analyze-job.js');

ok('analyze-job пишет tech_json (вкладка ТО не пустует)', () => {
  assert.ok(/tech_json/.test(JOB), 'в analyze-job.js по-прежнему нет tech_json');
});

ok('tech_json собирается из бригады анализа', () => {
  assert.ok(/crewState/.test(JOB), 'нет опоры на state.crew');
  assert.ok(/buildTechPlan/.test(JOB), 'техплан не собирается');
});

ok('правка РП не перезаписывается (filled_by / crew_source)', () => {
  assert.ok(/filled_by === 'rp'/.test(JOB), 'нет проверки filled_by = rp');
  assert.ok(/rpEdited/.test(JOB), 'нет флага «РП уже правил»');
});

ok('сбой техплана не валит закрытие анализа', () => {
  const block = JOB.slice(JOB.indexOf('tech_json'),
    JOB.indexOf('tech_json') + 4000);
  assert.ok(/catch/.test(block), 'нет try/catch вокруг сборки техплана');
});

// ── Функциональная проверка сборки ────────────────────────────────────────
const tech = require(path.join(root, 'src/services/rp-tech-plan.js'));
const PLAN = tech.buildTechPlan({
  estimate: {
    crew: [
      { role: 'Слесарь', role_code: 'worker', count: 4 },
      { role: 'ИТР (РП)', role_code: 'itr', count: 1, shifts_per_day: 1, shifts_locked: true }
    ],
    schedule: { work_days: 28, shift_mode: '1', shift_hours: 12 },
    mtr_suggestions: [{ name: 'Вода техническая', qty: 40, unit: 'м3', source: 'purchase', price: 50, kind: 'consumable' }],
    ai_meta: {}
  },
  smeta: {}, stock: null, ctx: {}, filledBy: 'mimir'
});

ok('buildTechPlan даёт непустой состав и срок', () => {
  assert.ok(PLAN.crew.length > 0, 'состав пуст');
  assert.strictEqual(PLAN.schedule.work_days, 28);
  assert.ok(PLAN.man_hours_total > 0, 'чел·ч не посчитаны');
});

ok('hasContent подтверждает, что техплан содержательный', () => {
  assert.strictEqual(tech.hasContent(PLAN), true);
});

// ═══ 2. Нейтрализатор: не выдумывать количество ══════════════════════════
const mtr = require(path.join(root, 'src/services/mtr-pipeline.js'));

ok('нейтрализатор без объёма: qty = null, а не 1', () => {
  const rows = mtr.deriveNeeds({
    positions: [{ name: 'Химическая промывка контура', category_name: 'chem_circuits', unit: 'м3', volume: null }],
    people: 0, trips: 1
  });
  const neut = rows.find((r) => /нейтрализатор/i.test(r.name));
  assert.ok(neut, 'нейтрализатор пропал из списка');
  assert.strictEqual(neut.qty, null, 'нейтрализатор получил qty = ' + neut.qty);
  assert.ok(neut.gap, 'нет причины, почему количество не посчитано');
  assert.ok(/объём не указан/.test(neut.gap), 'непонятная причина: ' + neut.gap);
});

ok('нейтрализатор с объёмом: количество считается', () => {
  const rows = mtr.deriveNeeds({
    positions: [{ name: 'Химическая промывка контура', category_name: 'chem_circuits', unit: 'м3', volume: 100 }],
    people: 0, trips: 1
  });
  const neut = rows.find((r) => /нейтрализатор/i.test(r.name));
  assert.ok(neut.qty > 0, 'нейтрализатор не посчитан при известном объёме');
  assert.strictEqual(neut.gap, undefined, 'лишний gap при известном объёме');
});

ok('смешанный случай: известная часть считается, строка помечена partial', () => {
  const rows = mtr.deriveNeeds({
    positions: [
      { name: 'Химическая промывка контура', category_name: 'chem_circuits', unit: 'м3', volume: 100 },
      { name: 'Химическая промывка второго контура', category_name: 'chem_circuits', unit: 'м3', volume: null }
    ],
    people: 0, trips: 1
  });
  const neut = rows.find((r) => /нейтрализатор/i.test(r.name));
  assert.ok(neut.qty > 0, 'известная часть потерялась');
  assert.strictEqual(neut.partial, true, 'нет пометки «занижено»');
});

ok('СИЗ по людям считаются (объём не нужен)', () => {
  const rows = mtr.deriveNeeds({ positions: [], people: 5, trips: 2 });
  const gloves = rows.find((r) => /перчатки/i.test(r.name));
  assert.ok(gloves, 'перчатки пропали');
  assert.strictEqual(gloves.qty, 10, 'перчаток должно быть 5 чел × 2 заезда');
});

// ═══ 3. Пометка «оборудование 1:1» в смете ═══════════════════════════════
const SMETA = read('src/services/asgard-smeta.js');

ok('строка G несёт пометку про амортизацию', () => {
  assert.ok(/оборудование 1:1, амортизация не выделена/.test(SMETA),
    'РП не увидит, что в себестоимость идёт полная цена');
});

ok('при доле меньше 100 % пометка другая (не путать 1:1 и долю)', () => {
  assert.ok(/доля закупки/.test(SMETA), 'нет пометки для частичной доли');
});

// ═══ 4. Ручная цена МТР переживает пересчёт ══════════════════════════════
const ROUTE = read('src/routes/tkp_quick.js');

ok('merge при пересчёте переносит цену, подтверждённую РП', () => {
  assert.ok(/prevByName/.test(ROUTE), 'нет индекса прошлых строк МТР');
  assert.ok(/rpPrice/.test(ROUTE), 'нет признака «цену задал РП»');
  assert.ok(/price_confirmed/.test(ROUTE), 'подтверждённость цены не переносится');
});

ok('удалённые РП строки не воскресают после пересчёта', () => {
  assert.ok(/removedByName/.test(ROUTE), 'нет учёта удалённых строк');
  assert.ok(/removed_by_rp: true/.test(ROUTE), 'маркер удаления теряется');
});

ok('перенос идёт по нормализованному имени, а не по индексу', () => {
  const block = ROUTE.slice(ROUTE.indexOf('prevByName'), ROUTE.indexOf('prevByName') + 1200);
  assert.ok(/norm\(/.test(block), 'ключ не нормализуется — перенос развалится на регистре');
});

// ═══ 5. Сквозная проверка: результат не ломает прежние тесты ═════════════
ok('deriveNeeds не возвращает отрицательных количеств', () => {
  const rows = mtr.deriveNeeds({
    positions: [{ name: 'Чистка', category_name: 'tubes', volume: 10, unit: 'м2' }],
    people: 3, trips: 1
  });
  rows.forEach((r) => {
    assert.ok(r.qty == null || r.qty >= 1, 'странное количество у ' + r.name + ': ' + r.qty);
  });
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
