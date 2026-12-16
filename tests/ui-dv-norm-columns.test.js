'use strict';
/**
 * Нормы, чел·ч, сутки, люди и бригада прямо в ведомости объёмов.
 * Регресс на дефект 18.11.2026 (жалоба РП).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * «Почему я не вижу норму выработки, сколько нужно чел·час, бригада и т.д.
 * Сколько персонала, как дальше делать просчёт, если на анализе я не могу
 * редактировать бригаду».
 *
 * Три причины:
 *   1. таблица ДВ выводила 9 колонок без чел·ч, суток и людей — цифры
 *      считались (`p.mh`, `p.days`, `p.people`), но не показывались;
 *   2. правка нормы жила только на этапе «Технология», куда РП не доходил;
 *   3. `commitAnalyzeToReview` не клал сводку норм в `report_json`, поэтому
 *      ТО вообще не видел трудозатрат без открытия просчёта.
 *
 * Запуск: node tests/ui-dv-norm-columns.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const UI = fs.readFileSync(path.join(root, 'public/assets/js/mimir_stages_ui.js'), 'utf8');
const CSS = fs.readFileSync(path.join(root, 'public/assets/css/mimir-stages.css'), 'utf8');
const JOB = fs.readFileSync(path.join(root, 'src/services/analyze-job.js'), 'utf8');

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

// ── 1. Колонки есть в шапке и в строках ───────────────────────────────────
ok('шапка ДВ содержит «Чел·ч»', () => {
  assert.ok(/<th>Чел·ч<\/th>/.test(UI), 'в шапке нет колонки «Чел·ч»');
});

ok('шапка ДВ содержит «Сутки»', () => {
  assert.ok(/<th>Сутки<\/th>/.test(UI), 'в шапке нет колонки «Сутки»');
});

ok('шапка ДВ содержит «Люди»', () => {
  assert.ok(/<th>Люди<\/th>/.test(UI), 'в шапке нет колонки «Люди»');
});

ok('в строке есть поле ввода чел·ч', () => {
  assert.ok(/data-pos-field="mh_input"/.test(UI), 'нет поля правки чел·ч');
});

ok('в строке есть поле ввода суток', () => {
  assert.ok(/data-pos-field="days_input"/.test(UI), 'нет поля правки суток');
});

ok('в строке есть поле ввода людей', () => {
  assert.ok(/data-pos-field="people"/.test(UI), 'нет поля правки людей');
});

// ── 2. Правка нормы уходит в norm_override ────────────────────────────────
ok('правка чел·ч/суток пишется в norm_override', () => {
  assert.ok(/norm_override:\s*ov/.test(UI), 'правка нормы не сохраняется в norm_override');
  assert.ok(/ov\.mh\s*=/.test(UI), 'нет записи чел·ч в свою норму');
  assert.ok(/ov\.work_days\s*=/.test(UI), 'нет записи суток в свою норму');
});

ok('своя норма помечена источником «rp»', () => {
  assert.ok(/source:\s*'rp'/.test(UI), 'своя норма не помечена как правка РП');
});

ok('люди — целое число, а не дробь', () => {
  assert.ok(/Math\.max\(1,\s*Math\.round\(n\)\)/.test(UI), 'люди округляются неверно');
});

// ── 3. CSS: 12 колонок, без наезда ────────────────────────────────────────
ok('CSS задаёт 12 колонок для таблицы ДВ', () => {
  const block = CSS.slice(CSS.indexOf('/* ДВ: 12 колонок'), CSS.indexOf('/* План:'));
  const n = (block.match(/nth-child\(/g) || []).length / 2;   // th + td пары
  assert.ok(n >= 12, 'колонок в стилях: ' + n);
});

ok('сумма процентов колонок ДВ не больше 100', () => {
  const block = CSS.slice(CSS.indexOf('/* ДВ: 12 колонок'), CSS.indexOf('/* План:'));
  const pcts = (block.match(/width:\s*([\d.]+)%/g) || []).map((s) => Number(s.replace(/[^\d.]/g, '')));
  const total = pcts.reduce((a, b) => a + b, 0);
  // Ширины дублируются для th и td — считаем половину (уникальные колонки).
  const unique = total / 2;
  assert.ok(unique <= 100.5, 'сумма ширин ' + unique + ' % > 100 — колонки налезут друг на друга');
});

ok('инлайн-поля имеют box-sizing: border-box', () => {
  const numBlock = CSS.slice(CSS.indexOf('.mst-inline-num {'), CSS.indexOf('.mst-inline-num:focus'));
  assert.ok(/box-sizing:\s*border-box/.test(numBlock), '.mst-inline-num без border-box');
  const selBlock = CSS.slice(CSS.indexOf('.mst-select--inline {'), CSS.indexOf('.mst-select--inline:hover'));
  assert.ok(/box-sizing:\s*border-box/.test(selBlock), '.mst-select--inline без border-box');
});

ok('на телефоне колонки Чел·ч/Сутки/Люди НЕ скрываются', () => {
  const mediaIdx = CSS.indexOf('@media (max-width: 560px)');
  assert.ok(mediaIdx > 0, 'нет медиа-блока для телефона');
  const media = CSS.slice(mediaIdx);
  const start = media.indexOf('.mst-table--dv th:nth-child(2)');
  assert.ok(start > 0, 'нет правила скрытия колонок ДВ на телефоне');
  // Берём ТОЛЬКО первое правило (до закрывающей скобки) — следующее
  // относится к другим таблицам и содержит «n + 6» законно.
  const rule = media.slice(start, media.indexOf('}', start) + 1);
  assert.ok(!/nth-child\(n \+ 6\)/.test(rule),
    'диапазон «n + 6» скрывает колонки 7–9 (чел·ч/сутки/люди)');
  assert.ok(/nth-child\(n \+ 10\)/.test(rule),
    'не скрыты технология и источник (10–11) — тесно на телефоне');
});

// ── 4. Сводка норм едет в карточку ТО ─────────────────────────────────────
ok('commitAnalyzeToReview пишет сводку норм', () => {
  assert.ok(/rj\.norm_summary\s*=/.test(JOB), 'сводка норм не пишется в report_json');
});

ok('сводка содержит man_hours', () => {
  assert.ok(/man_hours:/.test(JOB), 'в сводке нет человеко-часов');
});

ok('сводка содержит work_days и people_peak', () => {
  assert.ok(/work_days:/.test(JOB), 'в сводке нет суток');
  assert.ok(/people_peak:/.test(JOB), 'в сводке нет пика людей');
});

ok('сводка считает позиции с часами и без', () => {
  assert.ok(/with_mh:/.test(JOB), 'не видно, у скольких позиций часы есть');
});

// ── 5. Подсказка РП про свою норму ────────────────────────────────────────
ok('в таблице есть подсказка, что своя норма важнее справочника', () => {
  assert.ok(/своя норма\s+важнее справочника/i.test(UI),
    'РП не объяснено, что правка приоритетнее справочника');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
