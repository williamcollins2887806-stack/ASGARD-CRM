'use strict';
/**
 * Ручной режим без Мимира: карточка открывается пустыми блоками.
 *
 * ── Что проверяем ─────────────────────────────────────────────────────────
 * 1. Блоки бригады, МТР и заездов рендерятся при НУЛЕ позиций (раньше
 *    стоял ранний `return ''`, и в ручном режиме править было нечего).
 * 2. Режим `manual` пропускает «Приём» и «Чтение ТЗ» и ставит этап `dv`.
 * 3. Правка заездов сохраняется (applyVisitPatch) и доезжает до trip_count.
 *
 * Запуск: node tests/mimir-manual-entry.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const stage = require(path.join(root, 'src/services/mimir-tender-stages'));

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

const uiSrc = fs.readFileSync(path.join(root, 'public/assets/js/mimir_stages_ui.js'), 'utf8');

// ── 1. Статический контроль UI: ранние выходы убраны ─────────────────────
ok('crewBlockHtml не выходит при нуле позиций', () => {
  const fn = uiSrc.slice(uiSrc.indexOf('function crewBlockHtml'));
  const body = fn.slice(0, 1400);
  assert.ok(!/if \(!positions\.length\) return ''/.test(body),
    'остался ранний return при нуле позиций — блок бригады будет невидим');
});

ok('mtrBlockHtml не выходит при пустом перечне', () => {
  const fn = uiSrc.slice(uiSrc.indexOf('function mtrBlockHtml'));
  const body = fn.slice(0, 900);
  assert.ok(!/if \(!mtr\.length\) return ''/.test(body),
    'остался ранний return — МТР нельзя завести с нуля');
});

ok('visitsBlockHtml показывает форму при пустом плане', () => {
  const fn = uiSrc.slice(uiSrc.indexOf('function visitsBlockHtml'));
  const body = fn.slice(0, 1600);
  assert.ok(!/if \(!vp && !visits\.length\) return ''/.test(body),
    'остался ранний return — заезды нельзя завести с нуля');
  assert.ok(/visit-add/.test(body), 'нет кнопки «+ заезд» в пустом состоянии');
});

// ── 2. Режим manual в open() ─────────────────────────────────────────────
ok('open() принимает флаг manual', () => {
  const start = uiSrc.indexOf('async function open(opts)');
  const body = uiSrc.slice(start, start + 12000);
  assert.ok(/manual:\s*o\.manual === true/.test(body),
    'флаг manual не переносится в состояние карточки');
  assert.ok(/saveStage\('dv'/.test(body),
    'нет перевода на этап dv при ручном открытии');
});

ok('в ручном режиме не подписываемся на чужой прогон ИИ', () => {
  const fn = uiSrc.slice(uiSrc.indexOf('async function open(opts)'));
  const body = fn.slice(0, 6000);
  assert.ok(/_state\.manual \? false : await attachRunningAnalyze/.test(body),
    'attachRunningAnalyze вызывается и в ручном режиме — РП увидит «анализ идёт»');
});

// ── 3. applyVisitPatch ───────────────────────────────────────────────────
ok('applyVisitPatch объявлен и экспортирован', () => {
  assert.strictEqual(typeof stage.applyVisitPatch, 'function',
    'applyVisitPatch не экспортирован из mimir-tender-stages');
});

ok('заезды: 2 периода → mode visits, trip_count 2', () => {
  const r = stage.applyVisitPatch(stage.emptyState(), {
    visits: [
      { period_start: '2027-07-05', period_end: '2027-08-12' },
      { period_start: '2027-12-01', period_end: '2027-12-20' }
    ]
  });
  assert.strictEqual(r.visit_plan.mode, 'visits');
  assert.strictEqual(r.visit_plan.trip_count, 2);
  assert.strictEqual(r.visit_plan.visits.length, 2);
  assert.strictEqual(r.state.trip_count, 2);
});

ok('заезды: один период → mode continuous, trip_count 1', () => {
  const r = stage.applyVisitPatch(stage.emptyState(), {
    visits: [{ period_start: '2027-03-01', period_end: '2027-04-01' }]
  });
  assert.strictEqual(r.visit_plan.mode, 'continuous');
  assert.strictEqual(r.visit_plan.trip_count, 1);
});

ok('заезды: строка без дат и без метки отбрасывается', () => {
  // ── Уточнение 02.12.2026 ──────────────────────────────────────────────
  // Раньше тест требовал выкидывать ЛЮБУЮ строку без дат. Но 01.12.2026
  // поведение изменили намеренно: кнопка «+ Добавить заезд» создаёт пустую
  // строку, даты вводятся полем — если её выкидывать, кнопка визуально не
  // работает (строка исчезает на первом сохранении).
  //
  // Поэтому проверяем границу: строка без дат И без метки — мусор, её нет;
  // строка с `label` или `id` — черновик, она остаётся в карточке.
  const junk = stage.applyVisitPatch(stage.emptyState(), {
    visits: [
      { period_start: '2027-05-01', period_end: '2027-06-01' },
      {}
    ]
  });
  assert.strictEqual(junk.visit_plan.visits.length, 1,
    'строка без дат и без метки попала в заезды');
});

ok('заезды: строка с меткой без дат остаётся черновиком', () => {
  const draft = stage.applyVisitPatch(stage.emptyState(), {
    visits: [
      { period_start: '2027-05-01', period_end: '2027-06-01' },
      { label: 'без дат' }
    ]
  });
  assert.strictEqual(draft.visit_plan.visits.length, 2,
    'черновик заезда исчез — кнопка «+ Добавить заезд» не работает');
  const last = draft.visit_plan.visits[1];
  assert.strictEqual(last.period_start, null, 'у черновика не должно быть даты');
  assert.strictEqual(last.label, 'без дат');
});

ok('заезды: окно работ подтягивается из крайних дат', () => {
  const r = stage.applyVisitPatch(stage.emptyState(), {
    visits: [
      { period_start: '2027-12-01', period_end: '2027-12-20' },
      { period_start: '2027-07-05', period_end: '2027-08-12' }
    ]
  });
  assert.strictEqual(r.state.period_start, '2027-07-05');
  assert.strictEqual(r.state.period_end, '2027-12-20');
});

ok('заезды: ДД.ММ.ГГГГ нормализуется в ISO (как печатает РП)', () => {
  // Именно ДД.ММ.ГГГГ, а не ISO: эту форму вводит человек в поле заезда.
  // Раньше такой заезд молча отбрасывался (F-7 у верификатора).
  const r = stage.applyVisitPatch(stage.emptyState(), {
    visits: [{ period_start: '05.07.2027', period_end: '12.08.2027' }]
  });
  assert.strictEqual(r.visit_plan.visits.length, 1,
    'заезд с датой в формате ДД.ММ.ГГГГ потерялся');
  assert.strictEqual(r.visit_plan.visits[0].period_start, '2027-07-05');
  assert.strictEqual(r.visit_plan.visits[0].period_end, '2027-08-12');
});

ok('заезды: ISO тоже принимается', () => {
  const r = stage.applyVisitPatch(stage.emptyState(), {
    visits: [{ period_start: '2027-07-05', period_end: '2027-08-12' }]
  });
  assert.strictEqual(r.visit_plan.visits[0].period_start, '2027-07-05');
});

ok('заезды: после удаления ВСЕХ окно сбрасывается, а не остаётся мёртвым', () => {
  const seed = stage.applyVisitPatch(stage.emptyState(), {
    visits: [{ period_start: '2027-07-05', period_end: '2027-12-20' }]
  }).state;
  const r = stage.applyVisitPatch(seed, { visits: [] });
  assert.strictEqual(r.visit_plan.visits.length, 0);
  assert.strictEqual(r.visit_plan.mode, 'unknown', 'режим остался от удалённых заездов');
  assert.strictEqual(r.state.period_start, null, 'осталась дата удалённого заезда');
  assert.strictEqual(r.state.period_end, null);
});

ok('заезды: удаление всех заездов не падает', () => {
  const seed = stage.applyVisitPatch(stage.emptyState(), {
    visits: [{ period_start: '2027-07-05', period_end: '2027-08-12' }]
  }).state;
  const r = stage.applyVisitPatch(seed, { visits: [] });
  assert.strictEqual(r.visit_plan.visits.length, 0);
  assert.strictEqual(r.visit_plan.trip_count, 1, 'без заездов должен остаться один выезд');
});

// ── 4. Роут принимает visits ─────────────────────────────────────────────
ok('роут stage/patch принимает visits', () => {
  const src = fs.readFileSync(path.join(root, 'src/routes/tkp_quick.js'), 'utf8');
  assert.ok(/b\.visits \|\| b\.visit_plan/.test(src),
    'ветки правки заездов нет в роуте — UI сохранит, сервер ответит 400');
  assert.ok(/applyVisitPatch/.test(src), 'роут не зовёт applyVisitPatch');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
