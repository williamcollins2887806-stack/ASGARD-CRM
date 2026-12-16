'use strict';
/**
 * Один срок на весь контур + UI бригады рядом с ДВ.
 *
 * ── Почему «один срок» отдельным тестом ───────────────────────────────────
 * В системе срок считают ЧЕТЫРЕ места: `normalizeCalcPlan` (план),
 * `period-schedule` (график заездов), `asgard-smeta` (деньги) и превью
 * на клиенте. 07.11.2026 они уже разъезжались: план 1440 ч, смета 2016 ч —
 * 40 % расхождения. Повторять это нельзя, поэтому здесь проверяется, что
 * источник численности у всех ОДИН: `peak_on_site` из плана.
 *
 * ── Второй блок ───────────────────────────────────────────────────────────
 * UI: блок бригады стоит в ведомости объёмов и содержит все поля, которые
 * просил РП (роль, человек, смены, срок, вердикт). Проверка по исходнику —
 * без браузера: разметка и обработчики в одном файле.
 *
 * Запуск: node tests/crew-single-source.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const st = require(path.join(root, 'src/services/mimir-tender-stages.js'));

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

// ═══ Часть 1. Единый источник численности ════════════════════════════════
const DV = [
  { id: 'p1', name: 'Чистка теплообменника', mh: 600, volume: 1342.25, unit: 'м2' },
  { id: 'p2', name: 'Промывка контура', mh: 400, volume: 50, unit: 'м3' }
];
const RAW = {
  positions: [{ id: 'p1', name: 'Чистка теплообменника', mh: 600 },
    { id: 'p2', name: 'Промывка контура', mh: 400 }]
};
const OPTS = { crew_span: 5, shifts_per_day: 1, max_crews: 6, dv_positions: DV };

ok('план публикует peak_on_site (от него считают все остальные)', () => {
  const plan = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS));
  assert.ok(Number(plan.peak_on_site) > 0,
    'peak_on_site = ' + plan.peak_on_site + ' — графикам не от чего считать');
});

ok('peak_on_site при составе РП = производящие', () => {
  const plan = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      roles: [{ role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 },
        { role_code: 'master', count: 1 }, { role_code: 'observer', count: 4 }],
      work_days: 28, shifts_per_day: 1, shift_hours: 12
    }
  }));
  assert.strictEqual(plan.peak_on_site, 4, 'в численности срока лишние люди: ' + plan.peak_on_site);
  assert.strictEqual(plan.headcount_shift, 4, 'headcount_shift расходится с peak_on_site');
});

ok('срок плана = срок из анализа, если он передан', () => {
  const plan = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS, {
    crew_override: {
      roles: [{ role_code: 'worker', count: 4 }],
      work_days: 28, shifts_per_day: 1, shift_hours: 12
    }
  }));
  assert.strictEqual(plan.work_days, 28);
  assert.strictEqual(plan.work_days_source, 'crew_analysis');
});

ok('без override срок остаётся MH-инвариантом (не тронут)', () => {
  const plan = st.normalizeCalcPlan(RAW, Object.assign({}, OPTS));
  assert.strictEqual(plan.work_days_source, 'mh_invariant');
  assert.strictEqual(plan.work_days, 22);
});

// ── Маршрут и график берут численность из плана ──────────────────────────
const ROUTE = read('src/routes/tkp_quick.js');

ok('график заездов получает crew_size из плана, а не из настроек', () => {
  const block = ROUTE.slice(ROUTE.indexOf('planByPeriods({'),
    ROUTE.indexOf('planByPeriods({') + 600);
  assert.ok(/crew_size:\s*Number\(plan\.peak_on_site\)/.test(block),
    'period-schedule берёт штатное звено и разойдётся с просчётом');
});

ok('план получает crew_override из состояния', () => {
  assert.ok(/crew_override:\s*\(cur\.state && cur\.state\.crew\)/.test(ROUTE),
    'состав анализа не доезжает до normalizeCalcPlan');
});

ok('план получает окно работ для вердикта', () => {
  const block = ROUTE.slice(ROUTE.indexOf('crew_override:'), ROUTE.indexOf('crew_override:') + 700);
  assert.ok(/window_days/.test(block), 'окно не передаётся — вердикт не посчитать');
});

// ── pm-duty: фолбэк на бригаду анализа ───────────────────────────────────
const PM = read('src/routes/pm-duty.js');

ok('pm-duty берёт состав анализа, если плана ещё нет', () => {
  assert.ok(/analysisCrew/.test(PM), 'нет фолбэка на state.crew.roles');
  assert.ok(/st\.crew && Array\.isArray\(st\.crew\.roles\)/.test(PM),
    'не читает state.crew.roles');
});

ok('pm-duty берёт срок из анализа', () => {
  assert.ok(/st\.crew && st\.crew\.work_days/.test(PM), 'срок анализа не доезжает до сметы');
});

ok('pm-duty знает все роли сметы (иначе отбросит молча)', () => {
  ['welder', 'insulator', 'assembler', 'driver', 'safety'].forEach((code) => {
    assert.ok(new RegExp(code + ':').test(PM),
      'роль ' + code + ' отсутствует в CREW_LABEL — человек исчезнет из сметы');
  });
});

// ── finalize: бригада едет в карточку ────────────────────────────────────
ok('finalize передаёт бригаду в отчёт карточки', () => {
  assert.ok(/analysis_crew:/.test(ROUTE), 'бригада не сохраняется в report_json');
});

// ═══ Часть 2. UI: блок бригады рядом с ДВ ════════════════════════════════
const UI = read('public/assets/js/mimir_stages_ui.js');

ok('блок бригады рендерится в этапе ДВ', () => {
  assert.ok(/function crewBlockHtml/.test(UI), 'нет функции блока бригады');
  assert.ok(/\$\{crewBlockHtml\(\)\}/.test(UI), 'блок не вставлен в разметку этапа ДВ');
});

ok('блок стоит до графика заездов и МТР (рядом с ДВ)', () => {
  const iCrew = UI.indexOf('${crewBlockHtml()}');
  const iVisits = UI.indexOf('${visitsBlockHtml()}');
  const iMtr = UI.indexOf('${mtrBlockHtml()}');
  assert.ok(iCrew > 0 && iVisits > 0, 'не найдены блоки');
  assert.ok(iCrew < iVisits, 'бригада должна идти до графика заездов');
  assert.ok(iCrew < iMtr, 'бригада должна идти до МТР');
});

ok('поля: роль, человек, смены', () => {
  assert.ok(/data-crew-field="role_code"/.test(UI), 'нет выбора роли');
  assert.ok(/data-crew-field="count"/.test(UI), 'нет количества людей');
  assert.ok(/data-crew-field="shifts_per_day"/.test(UI), 'нет смен');
});

ok('ИТР и специалист ОТ: смены заблокированы на 1', () => {
  assert.ok(/itrLike/.test(UI), 'нет признака ИТР-подобной роли');
  assert.ok(/\$\{itrLike \? 'disabled' : ''\}/.test(UI),
    'смены ИТР не заблокированы — ФОТ задвоится');
});

ok('вердикт «не успевает» с числом нужных людей', () => {
  assert.ok(/Бригада не успевает/.test(UI), 'нет вердикта о сроке');
  assert.ok(/pv\.needed_people/.test(UI), 'вердикт без числа нужных людей');
  assert.ok(/data-act="crew-fit"/.test(UI), 'нет кнопки «Подставить состав»');
});

ok('накладные чел·смены показаны числом', () => {
  assert.ok(/overhead_person_shifts/.test(UI), 'РП не увидит, сколько стоит ИТР и мастер');
});

ok('добавление и удаление роли', () => {
  assert.ok(/data-act="crew-add"/.test(UI), 'нет кнопки добавления роли');
  assert.ok(/data-act="crew-del"/.test(UI), 'нет удаления роли');
});

ok('сброс к составу Мимира', () => {
  assert.ok(/data-act="crew-reset"/.test(UI), 'нет сброса к автоподбору');
});

ok('сохранение идёт через crew-патч, а не state целиком', () => {
  const block = UI.slice(UI.indexOf('async function patchCrew'));
  assert.ok(/body:\s*\{\s*crew:\s*patch/.test(block.slice(0, 800)),
    'бригада сохраняется через state — затрёт чужие поля');
});

ok('правка не стирает позиции из состояния', () => {
  const block = UI.slice(UI.indexOf('async function patchCrew'));
  assert.ok(!/positions:/.test(block.slice(0, 900)),
    'patchCrew трогает позиции');
});

// ── Превью считается локально, без запроса ───────────────────────────────
ok('превью считается локально (поле не ждёт сервер)', () => {
  assert.ok(/ui\.previewCrew\(/.test(UI), 'блок не использует локальное превью');
});

// ── CSS ──────────────────────────────────────────────────────────────────
const CSS = read('public/assets/css/mimir-stages.css');

ok('стили бригады на месте и на токенах темы', () => {
  assert.ok(/\.mst-crew-head/.test(CSS), 'нет стиля шапки блока');
  assert.ok(/\.mst-crew-row--side/.test(CSS), 'нет стиля накладной роли');
  assert.ok(/\.mst-crew-verdict--bad/.test(CSS), 'нет стиля вердикта');
  // Хардкод-цветов быть не должно: только токены.
  const block = CSS.slice(CSS.indexOf('.mst-crew-head'), CSS.indexOf('.mst-table--crew .mst-inline-num'));
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(block), 'в стилях бригады хардкод-цвет');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
