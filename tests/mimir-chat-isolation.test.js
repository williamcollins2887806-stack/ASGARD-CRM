#!/usr/bin/env node
'use strict';

/**
 * UI Мимира: развязка чатов и мысли (16.12.2026).
 *
 * ── Что случилось ───────────────────────────────────────────────────────
 * РП: «не могу создать ещё один чат, пока Мимир не ответил в другом чате»;
 * «мысли пропали, появилась плашка Мимир отвечает · шаг 3…».
 *
 * Причины:
 *   • S.sending/S.busyNote/поллинг были общими на всё окно чата;
 *   • S.think рисовался только у последнего сообщения;
 *   • metadata.steps писались только в конце хода.
 *
 * Эти проверки — статические (по исходнику UI) + поведенческие (через
 * минимальный расчёт по функциям).
 *
 * Запуск: node tests/mimir-chat-isolation.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ui = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. РАЗВЯЗКА ЧАТОВ ===');

check('есть resetActiveRun и поколение S.gen', () => {
  assert.ok(/function resetActiveRun\(/.test(ui), 'нет resetActiveRun');
  assert.ok(/gen:\s*0/.test(ui), 'нет поля S.gen');
  assert.ok(/S\.gen\s*=\s*\(S\.gen \|\| 0\) \+ 1/.test(ui), 'gen не инкрементируется');
});

check('новый чат и переключение сбрасывают занятость', () => {
  // Оба пути (openChat и newPersonalChat) начинаются с resetActiveRun.
  const openIdx = ui.indexOf('async function openChat(');
  const newIdx = ui.indexOf('async function newPersonalChat(');
  assert.ok(openIdx > 0 && newIdx > 0, 'нет openChat/newPersonalChat');
  const openBody = ui.slice(openIdx, openIdx + 400);
  const newBody = ui.slice(newIdx, newIdx + 500);
  assert.ok(/resetActiveRun\(\)/.test(openBody), 'openChat не сбрасывает занятость');
  assert.ok(/resetActiveRun\(\)/.test(newBody), 'newPersonalChat не сбрасывает занятость');
});

check('resetActiveRun снимает sending, busyNote, таймер поллинга, think', () => {
  const i = ui.indexOf('function resetActiveRun(');
  assert.ok(i > 0, 'нет resetActiveRun');
  const body = ui.slice(i, i + 600);
  ['S.sending = false', 'S.busyNote = null', 'clearTimeout(S.pollTimer)', 'S.think = null'].forEach((needle) => {
    assert.ok(body.includes(needle), 'resetActiveRun не делает: ' + needle);
  });
});

check('старый стрим не пишет в новый чат (stillCurrent)', () => {
  assert.ok(/function stillCurrent\(/.test(ui), 'нет stillCurrent');
  assert.ok(/if \(!stillCurrent\(\)\) \{ try \{ reader\.cancel\(\)/.test(ui),
    'цикл стрима не проверяет поколение');
  assert.ok(/if \(!stillCurrent\(\)\) return;\s*\n\s*S\.sending = false/.test(ui),
    'finally не защищает чужую занятость');
});

check('поллинг старого чата прекращается при переключении', () => {
  const i = ui.indexOf('function pollForAnswer(');
  assert.ok(i > 0, 'нет pollForAnswer');
  const body = ui.slice(i, i + 9000);
  assert.ok(/var myGen = S\.gen \|\| 0/.test(body), 'поллинг не фиксирует поколение');
  assert.ok(/if \(\(S\.gen \|\| 0\) !== myGen\) return;/.test(body), 'tick не проверяет поколение');
});

console.log('\n=== 2. МЫСЛИ ===');

check('частичные шаги (partial) видны из истории', () => {
  assert.ok(/stepsPartial:\s*md\.partial === true/.test(ui), 'stepsPartial не читается');
  assert.ok(/done:\s*!m\.stepsPartial/.test(ui), 'блок шагов не учитывает partial');
});

check('открытый блок при partial не сворачивается', () => {
  assert.ok(/open:\s*!!m\.stepsPartial/.test(ui), 'open не привязан к partial');
});

check('вfinally при смене чата не трогаем чужую ленту', () => {
  const i = ui.indexOf('} finally {', ui.indexOf('async function doSend('));
  assert.ok(i > 0, 'нет finally у doSend');
  const body = ui.slice(i, i + 300);
  assert.ok(stillFirst(body), 'finally должен начинаться с проверки stillCurrent');
  function stillFirst(s) { return /if \(!stillCurrent\(\)\) return;/.test(s); }
});

console.log('\n=== 3. ВОПРОС У ПОЛЯ ВВОДА (16.12.2026) ===');

check('док-блок вопроса рендерится в композере', () => {
  assert.ok(/function questionDockHtml\(/.test(ui), 'нет questionDockHtml');
  assert.ok(/function activeQuestion\(/.test(ui), 'нет activeQuestion');
  const i = ui.indexOf('function renderCompose()');
  const body = ui.slice(i, i + 2600);
  assert.ok(/questionDockHtml\(\)/.test(body), 'renderCompose не рисует док-блок вопроса');
});

check('в ленте вопрос — только текст (без вариантов)', () => {
  const i = ui.indexOf('function questionHtml(');
  const body = ui.slice(i, i + 500);
  assert.ok(/mca-q-ask/.test(body), 'нет текстового вида вопроса');
  assert.ok(!/mca-q-opt/.test(body.slice(0, 400)), 'варианты не должны остаться в ленте');
  const i2 = ui.indexOf('function streamFlowHtml(');
  const body2 = ui.slice(i2, i2 + 700);
  assert.ok(!/questionHtml\(f, th\)/.test(body2), 'внутри «Думал» вопрос больше не дублируется');
});

check('после ответа док-блок исчезает (renderCompose до/после)', () => {
  const i = ui.indexOf('async function answerQuestion(');
  const body = ui.slice(i, i + 2600);
  assert.ok(/renderCompose\(\)/.test(body), 'answerQuestion не перерисовывает композер');
  assert.ok(/answered = true/.test(body), 'вопрос не помечается отвеченным');
  assert.ok(/activeQuestion[\s\S]*?!f\.answered|activeQuestion[\s\S]*?!st\.answered/.test(ui),
    'activeQuestion не фильтрует отвеченные');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
