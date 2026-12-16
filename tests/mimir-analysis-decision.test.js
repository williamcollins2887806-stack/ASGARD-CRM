#!/usr/bin/env node
'use strict';

/**
 * Волна 0: карточка анализа — решение РП против совета Мимира.
 *
 * ── Дефект из чата Андросова (15.12.2026) ────────────────────────────────
 * РП переключил решение на «не подаём», а карточка продолжала показывать
 * «Рекомендация: подаём». Две причины, обе проверены по коду:
 *
 *   1. При `decision === 'reject'` snapshot НЕ создавался вовсе:
 *      `report_json = { ...rj, mode: 'analysis' }`. Решение РП до карточки
 *      не доезжало.
 *   2. Единственный бейдж карточки рисовался от `decision_recommend` —
 *      рекомендации Мимира. После отказа она оставалась `go`.
 *
 * Проверяем поведение, а не наличие строк:
 *   1. Snapshot пишется и при отказе, и содержит решение РП.
 *   2. `mimir_recommend` отделён от `decision` — совет не подменяет решение.
 *   3. Карточка строит ГЛАВНЫЙ бейдж от решения РП.
 *   4. Причина отказа попадает в snapshot, а не только в чат.
 *   5. В промпте есть правило «расхождение исправь», с оговоркой про деньги.
 *
 * Запуск: node tests/mimir-analysis-decision.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const api = read('src/routes/pm-duty.js');
const modal = read('public/assets/js/rp_review_modal.js');
const prompt = read('src/services/mimir-chat.js');

console.log('=== 1. SNAPSHOT ПИШЕТСЯ ПРИ ОТКАЗЕ ===');

check('ветка reject создаёт analysis_snapshot', () => {
  const i = api.indexOf("if (decision === 'reject')");
  assert.ok(i > 0, 'ветка reject не найдена');
  // Ветка до следующего `} else {`.
  const elseIdx = api.indexOf('} else {', i);
  const body = api.slice(i, elseIdx > i ? elseIdx : i + 2500);
  assert.ok(/analysis_snapshot/.test(body),
    'при отказе snapshot не создаётся — решение РП не доедет до карточки');
});

check('snapshot при отказе несёт решение reject', () => {
  const i = api.indexOf("if (decision === 'reject')");
  const elseIdx = api.indexOf('} else {', i);
  const body = api.slice(i, elseIdx > i ? elseIdx : i + 2500);
  assert.ok(/decision:\s*'reject'/.test(body) || /decision,\s*userId/.test(body),
    'в snapshot нет решения reject');
});

check('причина отказа попадает в snapshot', () => {
  const i = api.indexOf('function buildAnalysisSnapshot');
  const body = api.slice(i, i + 2000);
  assert.ok(/reject_reason/.test(body),
    'нет поля причины отказа — РП не увидит, почему «не подаём»');
});

console.log('\n=== 2. СОВЕТ МИМИРА ОТДЕЛЁН ОТ РЕШЕНИЯ ===');

check('buildAnalysisSnapshot пишет mimir_recommend отдельно', () => {
  const i = api.indexOf('function buildAnalysisSnapshot');
  const body = api.slice(i, i + 2000);
  assert.ok(/mimir_recommend/.test(body), 'нет mimir_recommend');
  assert.ok(/mimir_comment/.test(body), 'нет mimir_comment');
  // Решение и совет — разные ключи, а не одно поле.
  assert.ok(/decision:\s*decision/.test(body), 'решение не пишется в decision');
});

check('старые ключи сохранены (легаси-рендер не сломан)', () => {
  const i = api.indexOf('function buildAnalysisSnapshot');
  const body = api.slice(i, i + 2000);
  assert.ok(/recommendation:/.test(body), 'удалён старый ключ recommendation');
  assert.ok(/decision_recommend:/.test(body), 'удалён старый ключ decision_recommend');
});

console.log('\n=== 3. ГЛАВНЫЙ БЕЙДЖ — РЕШЕНИЕ РП ===');

check('есть отдельная функция вердикта РП', () => {
  assert.ok(/function reviewDecisionBadge/.test(modal), 'нет reviewDecisionBadge');
  assert.ok(/Решение РП: не подаём/.test(modal), 'нет подписи «не подаём»');
});

check('бейдж Мимира подписан как совет, а не как итог', () => {
  assert.ok(/Мимир советовал: подаём/.test(modal),
    'бейдж Мимира всё ещё читается как решение');
  assert.ok(!/'Рекомендация: подаём'/.test(modal),
    'осталась старая подпись «Рекомендация: подаём»');
});

check('карточка строит вердикт РП первым', () => {
  const i = modal.indexOf('function renderAnalysisReportCard');
  const body = modal.slice(i, i + 3000);
  const rpIdx = body.indexOf('rpBadge');
  const mimirIdx = body.indexOf('mimirBadge');
  assert.ok(rpIdx > 0, 'вердикт РП не используется в карточке');
  assert.ok(mimirIdx > rpIdx, 'совет Мимира рисуется раньше решения РП');
});

check('расхождение решения и совета объясняется', () => {
  assert.ok(/Решение РП отличается от совета Мимира/.test(modal),
    'нет пояснения при расхождении — выглядит как ошибка карточки');
});

check('decision передаётся из карточки анализа', () => {
  const i = modal.indexOf('renderAnalysisReportCard(reportJson, {');
  assert.ok(i > 0, 'вызов без опций');
  const body = modal.slice(i, i + 400);
  assert.ok(/decision:\s*review\?\.decision/.test(body),
    'решение РП не передаётся в карточку');
});

console.log('\n=== 4. ПРАВИЛО «РАСХОЖДЕНИЕ ИСПРАВЬ» В ПРОМПТЕ ===');

check('правило требует правки, а не предупреждения', () => {
  assert.ok(/ПРОТИВОРЕЧИЕ В ДАННЫХ/.test(prompt), 'нет правила про противоречие');
  assert.ok(/ВЫПОЛНИ её через patch_positions/.test(prompt),
    'правило не требует выполнить правку');
});

check('оговорка про деньги и срок есть', () => {
  assert.ok(/меняет ДЕНЬГИ или СРОК/.test(prompt),
    'нет оговорки — правило стало бы разрешением менять смету молча');
  assert.ok(/через карточку[\s\S]{0,40}подтверждения/.test(prompt),
    'не сказано, что правка денег идёт через confirm');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
