'use strict';
/**
 * Кластеризация заездов: период ВОР ≠ выезд.
 * Стык ≤3 дня, месяц на ~25 суток (fill≥60%), continuous из ТЗ.
 */

const path = require('path');
const vp = require(path.join(__dirname, '..', 'src', 'services', 'visit-plan'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ` expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

check('стык ≤3 дня → один заезд', () => {
  const out = vp.clusterAdjacentVisits([
    { id: 'v1', label: 'сен', period_start: '2027-09-01', period_end: '2027-09-28', work_days: 20, position_ids: ['a'] },
    { id: 'v2', label: 'окт', period_start: '2027-10-01', period_end: '2027-10-25', work_days: 18, position_ids: ['b'] }
  ]);
  eq(out.length, 1, 'смежные окна склеены');
  ok(Array.isArray(out[0].period_labels) && out[0].period_labels.length >= 2, 'подписи периодов сохранены');
});

check('разрыв >3 дней → два заезда', () => {
  const out = vp.clusterAdjacentVisits([
    { id: 'v1', label: 'май', period_start: '2027-05-01', period_end: '2027-05-10', work_days: 8, position_ids: ['a'] },
    { id: 'v2', label: 'сен', period_start: '2027-09-01', period_end: '2027-09-20', work_days: 15, position_ids: ['b'] }
  ]);
  eq(out.length, 2);
});

check('месяц на 25 суток (fill≥60%) → один заезд-пребывание', () => {
  const out = vp.clusterAdjacentVisits([
    { id: 'v1', label: 'ноябрь 2027', period_start: '2027-11-01', period_end: '2027-11-30', work_days: 22, position_ids: ['a'] },
    { id: 'v2', label: 'декабрь 2027', period_start: '2027-12-01', period_end: '2027-12-31', work_days: 20, position_ids: ['b'] }
  ]);
  eq(out.length, 1, 'подряд идущие месяцы при высокой загрузке');
});

check('mode=visits без visits → fallback на периоды позиций', () => {
  const plan = vp.buildVisitPlan({
    positions: [
      { id: '1', name: 'ТО-1', period: 'апрель 2027', period_start: '2027-04-01', period_end: '2027-04-30', days: 10, people: 4 },
      { id: '2', name: 'ТО-2', period: 'октябрь 2027', period_start: '2027-10-01', period_end: '2027-10-31', days: 12, people: 4 }
    ],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: 2 }
  });
  ok(plan.visits.length >= 1, 'visits не пустой');
  ok(plan.mode === 'visits' || plan.mode === 'unknown', 'режим visits или unknown с вопросом');
});

check('ТЗ continuous не отменяет график, когда модель назвала выезды', () => {
  // ── Почему ожидание изменилось (14.11.2026) ─────────────────────────────
  // Раньше здесь требовалось `continuous`: фраза «во время остановки» в ТЗ
  // перебивала график. На 2138 эта фраза есть в 6 документах — и правило
  // схлопнуло 12 выездов модели и 35 периодов позиций в ОДИН заезд, из-за
  // чего дорога и проживание посчитались однократно на 673 позиции.
  //
  // Фраза описывает ФОРМАТ работ (в остановку, без вывода в резерв), но не
  // отменяет график заказчика. Теперь график главнее: если модель назвала
  // число выездов или позиции дали периоды — они сохраняются, а ТЗ даёт
  // только пометку о формате.
  const plan = vp.buildVisitPlan({
    positions: [
      { id: '1', name: 'А', period: 'май', days: 5, people: 3 },
      { id: '2', name: 'Б', period: 'июнь', days: 5, people: 3 }
    ],
    text: 'Работы выполняются во время остановочного ремонта непрерывно',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: 2 },
    schedule: { mode: 'stop', days: 40 }
  });
  // График сохранён: два периода — два заезда, а не один.
  eq(plan.mode, 'visits');
  ok(plan.trip_count > 1, 'выездов должно быть больше одного, получено ' + plan.trip_count);
  // Конфликт источников зафиксирован для прозрачности — РП видит, что ТЗ
  // говорит про остановку, а график разбит по месяцам.
  ok(plan.conflicts && plan.conflicts.some((c) =>
    c.kind === 'tz_vs_vor' || c.kind === 'model_vs_docs' || c.resolved_as === 'continuous'),
  'конфликт ТЗ vs периоды зафиксирован');
});

console.log(`\nvisit-cluster: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
