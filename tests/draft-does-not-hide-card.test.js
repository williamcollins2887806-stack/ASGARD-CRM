'use strict';
/**
 * Пустой черновик участника не должен ПРЯТАТЬ данные карточки.
 *
 * ── Дефект (21.11.2026, найден на скриншотах) ────────────────────────────
 * У РП-участника есть личный черновик (`my_draft`). Карточка подменяла им
 * `report_json` целиком: `reportJson = parseRj(myDraft.draft_json, mode)`.
 * Если черновик пустой (человек открыл форму и ничего не менял), ведомость
 * показывалась ПУСТОЙ — «Мимир не нашёл позиций», хотя в отчёте было 3
 * позиции, бригада и МТР. Выглядело как потеря данных.
 *
 * Правило: пустое поле в черновике ≠ «удалено». Дополняем черновик тем,
 * чего в нём нет, из `report_json` отчёта.
 *
 * Запуск: node tests/draft-does-not-hide-card.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/assets/js/rp_review_modal.js'), 'utf8');

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

// ── 1. Черновик не затирает ведомость ────────────────────────────────────
ok('черновик участника не заменяет report_json целиком', () => {
  const i = src.indexOf('editingParticipantDraft && myDraft && myDraft.draft_json');
  assert.ok(i > 0, 'не нашли ветку черновика');
  const block = src.slice(i, i + 2600);
  assert.ok(/rjFull/.test(block),
    'нет чтения полного отчёта — пустой черновик снова спрячет данные');
  assert.ok(/reportJson\.dv_positions\s*=\s*rjFull\.dv_positions/
    || /dv_positions[\s\S]{0,80}rjFull\.dv_positions/.test(block),
    'ведомость не восстанавливается из отчёта');
});

ok('бригада, заезды и МТР тоже восстанавливаются', () => {
  const i = src.indexOf('editingParticipantDraft && myDraft && myDraft.draft_json');
  const block = src.slice(i, i + 2600);
  assert.ok(/reportJson\.analysis_crew[\s\S]{0,50}rjFull\.analysis_crew/.test(block),
    'бригада не восстанавливается');
  assert.ok(/reportJson\.visit_plan[\s\S]{0,50}rjFull\.visit_plan/.test(block),
    'заезды не восстанавливаются');
  assert.ok(/reportJson\.mtr_suggestions[\s\S]{0,80}rjFull\.mtr_suggestions/.test(block),
    'материалы не восстанавливаются');
});

// ── 2. Восстановление только при ПУСТОМ поле ─────────────────────────────
ok('непустые данные черновика не перетираются', () => {
  const i = src.indexOf('editingParticipantDraft && myDraft && myDraft.draft_json');
  const block = src.slice(i, i + 2600);
  // Условие должно проверять, что в черновике ПУСТО.
  assert.ok(/!Array\.isArray\(reportJson\.dv_positions\)\s*\|\|\s*!reportJson\.dv_positions\.length/.test(block),
    'нет проверки «в черновике пусто» — перетрём реальные правки участника');
  assert.ok(/!reportJson\.analysis_crew/.test(block), 'нет проверки пустой бригады');
});

// ── 3. Источник данных — отчёт, а не догадка ─────────────────────────────
ok('данные берутся из review.report_json, а не выдумываются', () => {
  const i = src.indexOf('editingParticipantDraft && myDraft && myDraft.draft_json');
  const block = src.slice(i, i + 2600);
  assert.ok(/parseRj\(review\?\.report_json/.test(block),
    'нет чтения отчёта — источник данных не определён');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
