#!/usr/bin/env node
'use strict';

/**
 * D-450: возврат на доработку ОТКРЫВАЕТ анализ, заполненные поля остаются.
 *
 * Класс дефекта (26.11.2026): `rework` от ТО снимал `is_final`, но НЕ обнулял
 * `analysis_finalized_at`. Фаза карточки считается по нему
 * (`CASE WHEN analysis_finalized_at IS NULL THEN 'analysis' ELSE 'calc'`),
 * поэтому РП оставался в просчёте, а PUT с mode='analysis' отбивался 409
 * «Анализ уже закрыт». Переделать анализ было нельзя без SQL
 * (прецеденты: tools/reopen_tender_1930.sql, тендер #2197).
 *
 * Что проверяем (статически, без БД — работает в verify:guards):
 *   1. `rework` обнуляет analysis_finalized_at и analysis_finalized_by_user_id.
 *   2. `rework` НЕ чистит содержимое отчёта (требование заказчика:
 *      «можно начать с нуля, но все заполненные поля остаются»).
 *   3. `analysis_snapshot` архивируется, а не удаляется (он нужен просчёту).
 *   4. Есть роут reopen-analysis с проверкой прав.
 *   5. Клиент знает метод reopenAnalysis, в карточке есть кнопка.
 *
 * Негативный контроль — tmp/_d450_neg_control.js: на версии файлов из HEAD
 * (до фикса) проверки обязаны быть красными.
 *
 * Запуск: node tests/d450-rework-reopens-analysis.test.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    failures.push({ name, error: e.message });
  }
}

const src = read('src/routes/pm-duty.js');

/** Тело ветки `action === 'rework'` до следующего `} else if` / закрытия. */
function reworkBlock(text) {
  const start = text.indexOf("} else if (action === 'rework') {");
  if (start < 0) throw new Error('ветка rework не найдена');
  const rest = text.slice(start);
  const end = rest.indexOf("{ }".replace(' ', ''), 10);
  // Ищем конец ветки: следующая `}` на нулевом отступе внутри функции.
  const m = /\n    \}/.exec(rest.slice(10));
  return m ? rest.slice(0, 10 + m.index + 6) : rest.slice(0, 6000);
}

check('ветка rework существует', () => {
  if (!src.includes("action === 'rework'")) throw new Error('нет ветки rework');
});

check('1. rework обнуляет analysis_finalized_at', () => {
  const b = reworkBlock(src);
  if (!/analysis_finalized_at\s*=\s*NULL/.test(b)) {
    throw new Error('в ветке rework нет `analysis_finalized_at = NULL` — дефект вернулся');
  }
  if (!/analysis_finalized_by_user_id\s*=\s*NULL/.test(b)) {
    throw new Error('в ветке rework не сброшен analysis_finalized_by_user_id');
  }
});

check('1b. rework возвращает mode в analysis', () => {
  const b = reworkBlock(src);
  if (!/rj\.mode\s*=\s*'analysis'/.test(b)) throw new Error('rework не ставит mode=analysis');
});

check('2. rework НЕ очищает содержимое отчёта', () => {
  const b = reworkBlock(src);
  // Опасные конструкции: обнуление полей отчёта целиком.
  const destructive = [
    /report_json\s*=\s*'\{\}'\s*::jsonb/,
    /report_json\s*=\s*jsonb_build_object\(\s*\)/,
    /DELETE\s+FROM\s+tender_rp_reviews/i,
    /\.\.\.\s*\{\s*\}\s*,/,
  ];
  for (const re of destructive) {
    if (re.test(b)) throw new Error(`rework чистит отчёт (${re}) — нарушено «поля остаются»`);
  }
  // Объёмы/бригада/МТР/смета не должны обнуляться в ветке.
  for (const field of ['dv_positions', 'analysis_crew', 'mtr', 'asgard_smeta', 'scope', 'summary']) {
    const wipe = new RegExp(`(delete\\s+rj\\.${field}|rj\\.${field}\\s*=\\s*(null|\\[\\]|''|""))`);
    if (wipe.test(b)) throw new Error(`rework обнуляет ${field}`);
  }
});

check('3. analysis_snapshot архивируется, а не теряется', () => {
  const b = reworkBlock(src);
  if (!/analysis_snapshots_archive/.test(b)) {
    throw new Error('нет архивации снимка — история закрытия анализа теряется');
  }
  if (!/archive\.push|\.push\(\{/.test(b)) throw new Error('снимок не кладётся в архив');
});

check('3b. архив ограничен (не пухнет бесконечно)', () => {
  const b = reworkBlock(src);
  if (!/slice\(-?\d+\)/.test(b)) throw new Error('архив снимков не ограничен по длине');
});

check('4. есть роут reopen-analysis', () => {
  if (!src.includes("'/:id/rp-review/reopen-analysis'")) {
    throw new Error('нет роута reopen-analysis');
  }
});

check('4b. reopen-analysis проверяет права и идемпотентен', () => {
  const i = src.indexOf("'/:id/rp-review/reopen-analysis'");
  const block = src.slice(i, i + 4000);
  if (!/already_open/.test(block)) throw new Error('роут не идемпотентен (нет already_open)');
  if (!/isWide|isAnalysisOwner|isCalc/.test(block)) throw new Error('роут не проверяет права');
  if (!/reply\.code\(403\)/.test(block)) throw new Error('роут не отдаёт 403');
  if (!/analysis_finalized_at\s*=\s*NULL/.test(block)) throw new Error('роут не снимает признак закрытия');
});

check('5. клиент знает reopenAnalysis', () => {
  const api = read('public/assets/js/registry_api.js');
  if (!/reopenAnalysis\s*\(/.test(api)) throw new Error('в registry_api.js нет reopenAnalysis');
  if (!/rp-review\/reopen-analysis/.test(api)) throw new Error('метод бьёт не в тот URL');
});

check('5b. в карточке есть кнопка «Вернуть на анализ»', () => {
  const modal = read('public/assets/js/rp_review_modal.js');
  if (!/data-rp-reopen-analysis/.test(modal)) throw new Error('нет кнопки в разметке');
  if (!/reopenAnalysis\(/.test(modal)) throw new Error('нет обработчика кнопки');
  if (!/canReopenAnalysis/.test(modal)) throw new Error('кнопка не гейтится по правам');
});

check('5c. кнопка не рисуется тем, кто не может (гейт прав)', () => {
  const modal = read('public/assets/js/rp_review_modal.js');
  // Ищем именно ВЫЧИСЛЕНИЕ флага, а не объявление `let canReopenAnalysis = false`.
  const m = /canReopenAnalysis = !isLocked[\s\S]{0,400}/.exec(modal);
  if (!m) throw new Error('флаг canReopenAnalysis не вычисляется (найдено только объявление)');
  const block = m[0];
  if (!/!isLocked/.test(block)) throw new Error('кнопка показывается заблокированному отчёту');
  if (!/analysis_finalized_at/.test(block)) throw new Error('кнопка не привязана к факту закрытия анализа');
  if (!/is_final/.test(block)) throw new Error('кнопка показывается финализированному отчёту');
  if (!/roleWide|isFinalOwner/.test(block)) throw new Error('нет проверки прав');
});

if (failures.length) {
  for (const f of failures) console.log(`FAIL  ${f.name}\n      ${String(f.error).replace(/\n/g, '\n      ')}`);
  console.log(`\nD450_REWORK_FAILED ${passed} passed, ${failures.length} failed`);
  process.exit(1);
}
console.log(`D450_REWORK_OK ${passed}/${passed}`);
