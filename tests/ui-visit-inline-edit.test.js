'use strict';
/**
 * График заездов: число заездов = строки, правка на месте, без prompt.
 *
 * Дефект #2215 (01.12.2026). РП нажал «Разобрать с Мимиром», анализ вернул
 * `visit_plan.trip_count = 5` и ПУСТОЙ `visits[]`. Карточка показала бейдж
 * «5 заездов» и плашку «отдельные заезды не заданы — просчёт считает работу
 * одним периодом». График был пустым, добавить заезд было нечем (кнопка
 * пропадала), а «бригада» и даты спрашивались системным `window.prompt`.
 *
 * Что доказываем:
 *  1. Поле «Заездов» раскладывается на строки графика (`syncVisitsToTripCount`).
 *  2. Уменьшение числа снимает хвост, вместе с привязками позиций и бригады.
 *  3. Стабильный `vN` — один формат для графика, позиций и бригады заезда.
 *  4. Ранний возврат без кнопки «Добавить заезд» устранён.
 *  5. `window.prompt` в правке заездов больше нет.
 *  6. Шаблон общей бригады копируется в заезд, ручной состав не перетирается.
 *
 * Запуск: node tests/ui-visit-inline-edit.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const RP_FILE = path.join(root, 'public/assets/js/rp_review_modal.js');
const MIMIR_FILE = path.join(root, 'public/assets/js/mimir_stages_ui.js');
const CSS_FILE = path.join(root, 'public/assets/css/rp-review-modal.css');

const RP = fs.readFileSync(RP_FILE, 'utf8');
const MIMIR = fs.readFileSync(MIMIR_FILE, 'utf8');
const CSS = fs.readFileSync(CSS_FILE, 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

/**
 * Достать модульную функцию из IIFE-модалки.
 *
 * Модалка — большой IIFE без экспортов, поэтому функции проверяем в песочнице:
 * вырезаем тело нужной функции по имени и исполняем с заглушками.
 */
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, 'не найдена функция ' + name);
  // Считаем баланс скобок от первой `{` тела.
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let i = braceStart;
  let inStr = null;
  let inTpl = false;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    const prev = src[i - 1];
    if (inStr) {
      if (ch === inStr && prev !== '\\') inStr = null;
      continue;
    }
    if (inTpl) {
      if (ch === '`' && prev !== '\\') inTpl = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '`') { inTpl = true; continue; }
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); continue; }
    if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 1; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, 'не закрыта функция ' + name);
  return src.slice(start, i + 1);
}

/** Песочница с функциями синхронизации заездов. */
function loadVisitHelpers() {
  const code = [
    extractFn(RP, 'nextVisitId'),
    extractFn(RP, 'crewTemplateRoles'),
    extractFn(RP, 'syncVisitsToTripCount'),
    extractFn(RP, 'sanitizeVisitDates'),
    extractFn(RP, 'reconcileVisitRows'),
    extractFn(RP, 'removeVisitAt'),
    extractFn(RP, 'normalizeVisitPlan')
  ].join('\n\n');
  const sandbox = { module: { exports: {} }, console };
  sandbox.exports = sandbox.module.exports;
  const wrapped = code + '\nmodule.exports = { nextVisitId, crewTemplateRoles, syncVisitsToTripCount, sanitizeVisitDates, reconcileVisitRows, removeVisitAt, normalizeVisitPlan };';
  vm.runInNewContext(wrapped, sandbox, { filename: 'rp_visit_helpers.js' });
  return sandbox.module.exports;
}

const H = loadVisitHelpers();

// ── 1. Число заездов = число строк ────────────────────────────────────────
check('trip_count=5 без visits создаёт 5 строк с id v1..v5', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 5, visits: [] },
    dv_positions: [],
    analysis_crew: { roles: [] }
  };
  H.syncVisitsToTripCount(rj, 5);
  assert.strictEqual(rj.visit_plan.visits.length, 5, 'строк не 5');
  assert.deepStrictEqual(
    rj.visit_plan.visits.map((v) => v.id),
    ['v1', 'v2', 'v3', 'v4', 'v5'],
    'id заездов не по порядку'
  );
  assert.strictEqual(rj.visit_plan.trip_count, 5, 'trip_count разошёлся со строками');
  assert.strictEqual(rj.visit_plan.mode, 'visits', 'режим не переключился');
  assert.strictEqual(rj.trip_count, 5, 'зеркало trip_count в отчёте не обновилось');
});

check('уменьшение строк не уменьшает заявленное число выездов', () => {
  // Канон 02.12.2026: `syncVisitsToTripCount` НЕ трогает заявленное число
  // вниз. Уменьшать его можно только явным действием РП (поле «Заездов»),
  // и там своя защита от потери позиций.
  const rj = {
    visit_plan: {
      mode: 'visits',
      trip_count: 4,
      visits: [
        { id: 'v1', label: 'Заезд 1', period_start: '2027-03-01', period_end: '2027-03-10' },
        { id: 'v2', label: 'Заезд 2', period_start: '2027-06-01', period_end: '2027-06-10' },
        { id: 'v3', label: 'Заезд 3', period_start: '2027-09-01', period_end: '2027-09-10' },
        { id: 'v4', label: 'Заезд 4', period_start: '2027-12-01', period_end: '2027-12-10' }
      ]
    },
    dv_positions: [
      { id: 'p1', visit_id: 'v1' },
      { id: 'p2', visit_id: 'v2' }
    ],
    analysis_crew: {
      roles: [{ role_code: 'worker', count: 2 }],
      visits: [
        { id: 'v1', label: 'Заезд 1', roles: [{ role_code: 'worker', count: 2 }] },
        { id: 'v4', label: 'Заезд 4', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    }
  };
  const res = H.syncVisitsToTripCount(rj, 2);
  assert.strictEqual(res.ok, true, 'безопасное уменьшение не прошло');
  assert.strictEqual(rj.visit_plan.visits.length, 2, 'осталось не 2 заезда');
  // Число выездов — решение про деньги, длина массива его не меняет.
  assert.strictEqual(rj.trip_count, 4, 'trip_count уменьшился вслед за строками');
  assert.strictEqual(rj.dv_positions[0].visit_id, 'v1', 'привязка рабочего заезда снята');
  assert.strictEqual(rj.dv_positions[1].visit_id, 'v2', 'привязка рабочего заезда снята');
  const crewIds = (rj.analysis_crew.visits || []).map((m) => m.id);
  assert.ok(!crewIds.includes('v4'), 'бригада снятого заезда осталась в составе');
});

check('шаблон общей бригады копируется в новый заезд', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 2, visits: [] },
    analysis_crew: {
      roles: [
        { role_code: 'worker', role: 'Слесарь', count: 3 },
        { role_code: 'master', role: 'Мастер / бригадир', count: 1 }
      ]
    }
  };
  H.syncVisitsToTripCount(rj, 2);
  const visits = rj.analysis_crew.visits;
  assert.strictEqual(visits.length, 2, 'бригада не разложена по заездам');
  assert.strictEqual(visits[0].roles.length, 2, 'шаблон ролей не скопирован');
  assert.strictEqual(visits[1].roles[0].count, 3, 'количество роли потерялось');
});

check('ручной состав заезда не перетирается правкой числа', () => {
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 2,
      visits: [
        { id: 'v1', label: 'Заезд 1' },
        { id: 'v2', label: 'Заезд 2' }
      ]
    },
    analysis_crew: {
      roles: [{ role_code: 'worker', count: 2 }],
      visits: [{ id: 'v1', label: 'Заезд 1', roles: [{ role_code: 'chemist', count: 4 }] }]
    }
  };
  H.syncVisitsToTripCount(rj, 2);
  const v1 = rj.analysis_crew.visits.find((m) => m.id === 'v1');
  assert.strictEqual(v1.roles[0].role_code, 'chemist', 'ручной состав заезда затёрт');
  assert.strictEqual(v1.roles[0].count, 4, 'количество ручного состава изменилось');
});

// ── 2. Стабильный id ──────────────────────────────────────────────────────
check('nextVisitId продолжает нумерацию, а не повторяет v1', () => {
  assert.strictEqual(H.nextVisitId([]), 'v1');
  assert.strictEqual(H.nextVisitId([{ id: 'v1' }, { id: 'v3' }]), 'v4');
  assert.strictEqual(H.nextVisitId([{ id: 'visit-9' }]), 'v1',
    'чужой формат не должен ломать нумерацию');
});

check('normalizeVisitPlan переводит visit-N и индекс в vN', () => {
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 2,
      visits: [
        { id: 'visit-1', label: 'Первый' },
        { id: null, label: 'Второй' }
      ]
    },
    dv_positions: [
      { id: 'p1', visit_id: 'visit-1' },
      { id: 'p2', visit_id: 'v2' }
    ],
    analysis_crew: {
      visits: [{ id: 'visit-1', roles: [{ role_code: 'worker', count: 2 }] }]
    }
  };
  H.normalizeVisitPlan(rj);
  assert.deepStrictEqual(rj.visit_plan.visits.map((v) => v.id), ['v1', 'v2']);
  assert.strictEqual(rj.dv_positions[0].visit_id, 'v1', 'привязка позиции не переведена');
  assert.strictEqual(rj.dv_positions[1].visit_id, 'v2');
  assert.strictEqual(rj.analysis_crew.visits[0].id, 'v1', 'бригада заезда не переехала на новый id');
});

// ── 3. Ранний возврат без кнопки добавления ───────────────────────────────
check('число выездов не переписывается молча (прод #2199)', () => {
  // Анализ дал 5 выездов и ОДНУ строку без дат. Сохранение не должно
  // уменьшить дорогу впятеро: число выездов — решение РП, а не следствие
  // длины массива.
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 5, confirmed_by: 'rp', unconfirmed: false,
      visits: [{ id: 'v1', label: 'режим не подтверждён', period_start: null, period_end: null }]
    },
    dv_positions: [],
    analysis_crew: { roles: [] }
  };
  H.normalizeVisitPlan(rj);
  assert.strictEqual(rj.visit_plan.trip_count, 5,
    'trip_count уменьшился без решения РП — дорога и проживание упадут в 5 раз');
});

check('подтверждённое РП число достраивает строки, а не теряется', () => {
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 4, confirmed_by: 'rp', unconfirmed: false,
      visits: [{ id: 'v1', label: 'Заезд 1', period_start: '2027-03-01', period_end: '2027-03-10' }]
    },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  H.reconcileVisitRows(rj);
  assert.strictEqual(rj.visit_plan.visits.length, 4, 'строки не достроены по числу РП');
  assert.strictEqual(rj.visit_plan.trip_count, 4);
});

check('число выездов не уменьшается, строки достраиваются до него', () => {
  // FAIL верификатора (01.12.2026): на #2215 сохранение резало trip_count
  // 5 → 3 (−1,69 млн ₽). Второй FAIL: поле `confirmed_by` на проде не
  // заполнено, и достройка «только для РП» не срабатывала — карточка
  // показывала «5 заездов» при 3 строках.
  //
  // Теперь правило одно и без условий: число выездов — решение, влияющее
  // на дорогу. Строк меньше — достраиваем пустые (данных не теряем),
  // число никогда не режем.
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 5, visits: [{ id: 'v1' }, { id: 'v2' }] },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  H.reconcileVisitRows(rj);
  assert.strictEqual(rj.visit_plan.trip_count, 5, 'число выездов уменьшилось — дорога упадёт');
  assert.strictEqual(rj.visit_plan.visits.length, 5,
    'строки не достроены: график и смета расходятся');
  // Позиций в новых строках нет — достройка не выдумывает работу.
  assert.strictEqual((rj.dv_positions || []).length, 0, 'достройка создала позиции');
});

check('достройка идемпотентна: повторное открытие ничего не добавляет', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 4, visits: [{ id: 'v1' }] },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  H.reconcileVisitRows(rj);
  const once = rj.visit_plan.visits.length;
  H.reconcileVisitRows(rj);
  assert.strictEqual(rj.visit_plan.visits.length, once, 'каждое открытие плодит заезды');
  assert.strictEqual(once, 4, 'достроено не до заявленного числа');
});

check('строк больше числа — число подтягивается к графику', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 2,
      visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  H.reconcileVisitRows(rj);
  assert.strictEqual(rj.visit_plan.trip_count, 3, 'число не подтянулось к видимым заездам');
});

check('«Разложить на N» — явное действие, строки создаются', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 5, visits: [] },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  H.syncVisitsToTripCount(rj, 5);
  assert.strictEqual(rj.visit_plan.visits.length, 5, 'явное действие не создало строк');
});

check('даты документов снимаются в модели, а строка остаётся', () => {
  // FAIL верификатора: рендер снимал даты только в копии, а report_json
  // оставался с августом 2021 — просчёт считал 31 сутки вместо 10
  // (ФОТ 2 180 000 против 1 157 000). Проверяем модель, а не разметку.
  const rj = {
    schedule: { start_plan: '2027-03-01' },
    visit_plan: {
      mode: 'visits', trip_count: 3, confirmed_by: 'rp',
      visits: [
        { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
        { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
        { id: 'v3', label: 'Заезд 3', period_start: '2027-05-01', period_end: '2027-05-10' }
      ]
    },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  const dropped = H.sanitizeVisitDates(rj);
  assert.strictEqual(dropped, 2, 'снято не 2 даты');
  assert.strictEqual(rj.visit_plan.visits.length, 3, 'строки заездов исчезли');
  assert.strictEqual(rj.visit_plan.visits[0].period_start, null,
    'дата-цитата осталась в модели — просчёт посчитает по ней');
  assert.ok(rj.visit_plan.visits[0].dropped_period, 'снятая дата не сохранена для подсказки');
  assert.strictEqual(rj.visit_plan.visits[2].period_start, '2027-05-01',
    'рабочая дата снята зря');
});

check('удаление первого заезда не съезжает привязками', () => {
  // FAIL верификатора 01.12.2026: удалили первый из трёх — строка «апрель»
  // унесла бригаду «март», апрельская позиция оказалась в мае, в просчёте
  // апрель получал people 1 вместо 7.
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 3,
      visits: [
        { id: 'v1', label: 'март' },
        { id: 'v2', label: 'апрель' },
        { id: 'v3', label: 'май' }
      ]
    },
    dv_positions: [
      { id: 'p1', visit_id: 'v2' },
      { id: 'p2', visit_id: 'v3' }
    ],
    analysis_crew: {
      visits: [
        { id: 'v1', roles: [{ role_code: 'worker', count: 1 }] },
        { id: 'v2', roles: [{ role_code: 'worker', count: 7 }] },
        { id: 'v3', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    }
  };
  const removed = H.removeVisitAt(rj, 0);
  assert.strictEqual(removed, true, 'удаление не сработало');
  assert.strictEqual(rj.visit_plan.visits.length, 2);
  assert.strictEqual(rj.visit_plan.visits[0].label, 'апрель');
  assert.strictEqual(rj.dv_positions[0].visit_id, 'v1', 'позиция апреля уехала в чужой заезд');
  assert.strictEqual(rj.dv_positions[1].visit_id, 'v2', 'позиция мая уехала в чужой заезд');
  const april = rj.analysis_crew.visits.find((m) => m.id === 'v1');
  assert.ok(april && april.roles[0].count === 7,
    'апрель получил не свою бригаду: ' + JSON.stringify(april));
  const may = rj.analysis_crew.visits.find((m) => m.id === 'v2');
  assert.ok(may && may.roles[0].count === 9,
    'май получил не свою бригаду: ' + JSON.stringify(may));
  assert.ok(!rj.analysis_crew.visits.some((m) => m.roles && m.roles[0].count === 1),
    'состав удалённого марта остался');
});

check('удаление заезда с позициями запрещено', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 2, visits: [{ id: 'v1' }, { id: 'v2' }] },
    dv_positions: [{ id: 'p1', visit_id: 'v1' }],
    analysis_crew: { visits: [] }
  };
  assert.strictEqual(H.removeVisitAt(rj, 0), false, 'заезд с работой удалился молча');
  assert.strictEqual(rj.visit_plan.visits.length, 2, 'заезд всё-таки пропал');
});

check('уменьшение числа заездов с позициями запрещено, а не молчит', () => {
  // FAIL верификатора 01.12.2026: «Заездов 3 → 1» при двух привязанных
  // позициях снимало visit_id молча: ФОТ 1 224 000 → 621 000, логистика в
  // 8–9 раз, ни одного предупреждения.
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 3,
      visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] },
    dv_positions: [{ id: 'p1', visit_id: 'v2' }, { id: 'p2', visit_id: 'v3' }],
    analysis_crew: { roles: [] }
  };
  const res = H.syncVisitsToTripCount(rj, 1);
  assert.strictEqual(res.ok, false, 'урезание прошло молча — часы выпадут из сметы');
  assert.strictEqual(res.positions, 2, 'не посчитаны позиции, которые потерялись бы');
  assert.strictEqual(rj.visit_plan.visits.length, 3, 'заезды всё-таки срезаны');
  assert.strictEqual(rj.dv_positions[0].visit_id, 'v2', 'привязка позиции снята');
});

check('уменьшение без позиций проходит, число выездов не трогается', () => {
  const rj = {
    visit_plan: { mode: 'visits', trip_count: 3,
      visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] },
    dv_positions: [], analysis_crew: { roles: [] }
  };
  const res = H.syncVisitsToTripCount(rj, 1);
  assert.strictEqual(res.ok, true, 'уменьшение пустых заездов запрещено зря');
  assert.strictEqual(rj.visit_plan.visits.length, 1);
  assert.strictEqual(rj.visit_plan.trip_count, 3,
    'число выездов уменьшилось вслед за строками');
});

check('пустые visits при заполненных сроках не прячут «Добавить заезд»', () => {
  // Ветка непустого visit_plan с пустым visits — именно она закрывала блок
  // раньше, чем рисовалась кнопка (карточка #2215).
  const marker = 'Кнопка добавления остаётся всегда';
  const i = RP.indexOf(marker);
  assert.ok(i > 0, 'не найдена ветка пустых заездов с кнопкой добавления');
  const chunk = RP.slice(i, i + 4000);
  assert.ok(/data-rp-visit-add/.test(chunk),
    'кнопка «Добавить заезд» отсутствует в ветке пустых заездов');
  assert.ok(/data-rp-visit-split/.test(chunk),
    'нет предложения разложить число заездов на строки');
});

// ── 4. Больше нет window.prompt в правке заездов ──────────────────────────
check('правка заездов не зовёт window.prompt', () => {
  const start = RP.indexOf('function bindVisitSchedule()');
  assert.ok(start > 0, 'bindVisitSchedule не найдена');
  const end = RP.indexOf('function bindModal()', start);
  const body = RP.slice(start, end > start ? end : start + 12000);
  // Ищем именно ВЫЗОВ, а не упоминание в комментарии.
  const calls = body.match(/window\.prompt\s*\(/g) || [];
  assert.strictEqual(calls.length, 0,
    'в правке заездов остался блокирующий window.prompt: ' + calls.length);
});

check('Мимир добавляет заезд без window.prompt', () => {
  const i = MIMIR.indexOf("[data-act=\"visit-add\"]");
  assert.ok(i > 0, 'кнопка «+ заезд» в Мимире не найдена');
  const chunk = MIMIR.slice(i, i + 1600);
  assert.ok(!/window\.prompt/.test(chunk),
    'в Мимире остался prompt для периода заезда');
  assert.ok(/data-visit-start/.test(MIMIR),
    'в Мимире нет полей дат заезда');
});

// ── 5. Даты и бригада редактируются в строке ──────────────────────────────
check('в строке Ганта есть поля дат заезда', () => {
  assert.ok(/data-rp-visit-start=/.test(RP), 'нет поля начала заезда');
  assert.ok(/data-rp-visit-end=/.test(RP), 'нет поля конца заезда');
  assert.ok(/data-rp-visit-del=/.test(RP), 'нет удаления заезда');
});

check('в строке заезда есть мини-таблица ролей, а не строка «слесарь 3»', () => {
  assert.ok(/data-rp-visit-crew-role=/.test(RP), 'нет селекта роли заезда');
  assert.ok(/data-rp-visit-crew-count=/.test(RP), 'нет количества человек в заезде');
  assert.ok(/rp-visit-crew/.test(CSS), 'нет стилей состава бригады заезда');
});

// ── 6. CSS: правка дат не ломает строку ───────────────────────────────────
check('стили полей дат заезда есть', () => {
  assert.ok(/\.rp-visit-row__dates--edit/.test(CSS), 'нет стилей режима правки дат');
  assert.ok(/\.rp-visit-del\b/.test(CSS), 'нет стиля кнопки удаления');
});

console.log('\n' + (fail ? 'FAILED' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
