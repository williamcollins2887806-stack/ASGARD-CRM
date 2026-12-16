'use strict';
/**
 * График заездов: годовая ось по месяцам, а не «один месяц».
 * Регресс на дефект 18.11.2026 (жалоба РП).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * «График заездов — не информативный. Я не вижу сверху весь год, а только
 * 1 месяц. Проверь как выглядит график Ганта в CRM и сделай так же».
 *
 * Ось строилась ТОЛЬКО из месяцев заездов: заезд 05.07–12.08.2027 давал
 * две колонки «июл 27 | авг 27», и весь контекст года исчезал. Из такого
 * графика нельзя понять, что работы — короткий отрезок в середине года.
 *
 * Теперь ось — 12 месяцев календарного года окна работ, полосы заездов
 * стоят внутри, текущий месяц подсвечен, год подписан.
 *
 * Запуск: node tests/ui-visit-gantt-year.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const RP = fs.readFileSync(path.join(root, 'public/assets/js/rp_review_modal.js'), 'utf8');
const UI = fs.readFileSync(path.join(root, 'public/assets/js/mimir_stages_ui.js'), 'utf8');
const CSS = fs.readFileSync(path.join(root, 'public/assets/css/rp-review-modal.css'), 'utf8');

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

// ── 1. Ось строится на 12 месяцев ─────────────────────────────────────────
ok('карточка РП добавляет весь год окна (12 месяцев)', () => {
  assert.ok(/for \(let m = 1; m <= 12; m \+= 1\)/.test(RP),
    'ось не расширяется до 12 месяцев');
  assert.ok(/Годовая ось, а не «один месяц»/.test(RP),
    'нет пояснения, зачем годовая ось');
});

ok('ось учитывает переход через год', () => {
  assert.ok(/for \(let y = firstY \+ 1; y <= lastY; y \+= 1\)/.test(RP),
    'заезды следующего года потеряются');
});

// ── 2. Полоса не вылезает за ось ──────────────────────────────────────────
ok('monthSpan ограничен длиной оси', () => {
  const fn = RP.slice(RP.indexOf('function monthSpan'), RP.indexOf('function monthSpan') + 1200);
  assert.ok(/Math\.min\(months\.length - from/.test(fn),
    'ширина полосы не ограничена — grid-column вылезет за сетку');
});

ok('заезд, начавшийся до оси, не растягивается на всю ось', () => {
  const fn = RP.slice(RP.indexOf('function monthSpan'), RP.indexOf('function monthSpan') + 1200);
  assert.ok(/to = j < 0 \? \(i < 0 \? 0 : months\.length - 1\) : j/.test(fn),
    'конец вне оси обрабатывается как «from» — полоса растянется');
});

// ── 3. Подписи: год и текущий месяц ───────────────────────────────────────
ok('в шапке оси подписан год', () => {
  assert.ok(/rp-visit-grid__year/.test(RP), 'нет подписи года в оси');
  assert.ok(/rp-visit-grid__year/.test(CSS), 'нет стиля подписи года');
});

ok('текущий месяц подсвечен', () => {
  assert.ok(/is-now/.test(RP), 'нет класса is-now у текущего месяца');
  assert.ok(/\.rp-visit-grid__months span\.is-now/.test(CSS), 'нет стиля подсветки');
});

// ── 4. Модалка этапов: полосы вместо карточек ─────────────────────────────
ok('visitsBlockHtml рисует ось месяцев, а не только карточки', () => {
  const fn = UI.slice(UI.indexOf('function visitsBlockHtml'), UI.indexOf('function mtrBlockHtml'));
  assert.ok(/Array\.from\(\{ length: 12 \}/.test(fn),
    'в модалке этапов нет 12-месячной оси');
  assert.ok(/grid-template-columns:repeat\(\$\{axis\.length\},1fr\)/.test(fn),
    'полосы заездов не привязаны к сетке месяцев');
});

ok('в модалке этапов даты остались в подписи заезда', () => {
  const fn = UI.slice(UI.indexOf('function visitsBlockHtml'), UI.indexOf('function mtrBlockHtml'));
  assert.ok(/fmtD\(v\.period_start\)/.test(fn), 'даты заезда пропали');
});

ok('трудосутки и люди не потерялись при смене вида', () => {
  const fn = UI.slice(UI.indexOf('function visitsBlockHtml'), UI.indexOf('function mtrBlockHtml'));
  assert.ok(/трудосут\./.test(fn), 'пропали трудосутки');
  assert.ok(/чел\./.test(fn), 'пропали люди');
});

// ── 5. Мобильная адаптация ────────────────────────────────────────────────
ok('на узком экране подписи месяцев не выбрасываются', () => {
  const block = CSS.slice(CSS.indexOf('@media (max-width: 900px)'), CSS.indexOf('@media (max-width: 900px)') + 400);
  assert.ok(/rp-visit-grid__months span/.test(block), 'нет правила для подписей на планшете');
  assert.ok(!/display:\s*none/.test(block), 'подписи месяцев скрыты — ось теряет смысл');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
