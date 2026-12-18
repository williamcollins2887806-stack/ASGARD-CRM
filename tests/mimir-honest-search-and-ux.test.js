#!/usr/bin/env node
'use strict';
/**
 * mimir-honest-search-and-ux.test.js — ответы Мимира без техно-шума и с глубоким обдумыванием (17.12.2026).
 *
 * ── Требования заказчика (переписка 1232) ────────────────────────────────
 *   1. «Подключи ему effort max, чтобы он не отвечал первое, что попалось».
 *      → в baseStreamOpts reasoning.effort = max (настраивается MIMIR_REASONING_EFFORT).
 *   2. «Много технических ответов для обычных пользователей».
 *      → stripTechNoise вырезает «служебную проверку», перечни GET /api, «ничего не записано»;
 *        промпт запрещает адреса API/HTTP-коды в ответе.
 *   3. «Куда-то пропадают рассуждения; пусть будут в любом случае, даже на английском».
 *      → reasoningFallback больше не отбрасывает английские фразы (только утечки промпта).
 *   4. «До ответа не вижу рассуждений, а после вижу».
 *      → flushSay(true) вызывается на первом delta, чтобы хвост мыслей ушёл ДО ответа;
 *        блок «Думаю» не сворачивается в момент старта ответа.
 *   5. «Мимир отвечает нет, хотя на складе есть ПРЕУС».
 *      → инструмент search_market (products + equipment) + правило промпта.
 *   6. «В чате не открывается выпадающий список; нет кнопки Скачать, только Открыть».
 *      → обработчик data-mca-file-group; в «Созданных» есть data-mca-created-dl «Скачать».
 *
 * Запуск: node tests/mimir-honest-search-and-ux.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const api = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
const chat = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
const tools = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
const registry = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-tools-registry.js'), 'utf8');
const desk = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. ГЛУБОКОЕ ОБДУМЫВАНИЕ (effort max) ===');

check('reasoning.effort задан max в базовом стриме чата', () => {
  const i = api.indexOf('const baseStreamOpts');
  assert.ok(i > 0, 'нет baseStreamOpts');
  const block = api.slice(i, i + 2200);
  assert.ok(/reasoning:\s*\{[\s\S]{0,200}effort:\s*process\.env\.MIMIR_REASONING_EFFORT\s*\|\|\s*'max'/.test(block),
    'effort max не передан — модель снова отвечает первое, что попалось');
  assert.ok(/maxTokens:\s*32000/.test(block),
    'бюджет ответа мал — max-рассуждение съест весь лимит и content будет пуст');
});

check('промпт требует проверять все реестры до ответа «нет»', () => {
  assert.ok(/## ДУМАЙ ДО ОТВЕТА/.test(chat), 'нет правила о глубокой проверке');
  assert.ok(/search_market/.test(chat), 'промпт не знает про search_market');
  assert.ok(/equipment/.test(chat), 'промпт не объясняет, что техника живёт в equipment');
});

console.log('\n=== 2. БЕЗ ТЕХНО-ШУМА ===');

check('stripTechNoise есть и вырезает служебные отписки', () => {
  assert.ok(/function stripTechNoise\(text\)/.test(api), 'нет функции stripTechNoise');
  assert.ok(/stripTechNoise\(analyzed\.text\)/.test(api), 'очистка не применяется к ответу');
  assert.ok(/служебн/.test(api) && /записи\\s\+не\\s\+было/.test(api),
    'нет шаблона «служебная проверка / записи не было»');
  assert.ok(/GET\\s\+\\\/api/.test(api), 'нет шаблона перечня HTTP-вызовов');
});

check('промпт запрещает адреса API и HTTP-коды в ответе', () => {
  assert.ok(/## КАК ГОВОРИТЬ С ПОЛЬЗОВАТЕЛЕМ/.test(chat), 'нет раздела о человеческой речи');
  assert.ok(/GET \/api/.test(chat), 'нет запрета адресов API');
  assert.ok(/служебная проверка/.test(chat), 'нет запрета служебных отписок');
});

console.log('\n=== 3. РАССУЖДЕНИЯ НЕ ПРОПАДАЮТ ===');

check('reasoningFallback не отсекает английские фразы', () => {
  const m = api.match(/function reasoningFallback\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет reasoningFallback');
  assert.ok(!/if \(!\/\[а-яёА-ЯЁ\]\/\.test\(s\)\) continue/.test(m[0]),
    'английская мысль снова выброшена');
  assert.ok(/looksLikePromptLeak\(s\)/.test(m[0]), 'утечки промпта не отсекаются');
});

check('мысли сбрасываются ДО первой буквы ответа', () => {
  assert.ok(/answerStarted/.test(api), 'нет учёта начала ответа');
  assert.ok(/if \(!answerStarted\) \{[\s\S]{0,120}flushSay\(true\)/.test(api),
    'flushSay(true) не вызывается на старте ответа — мысли придут после');
  assert.ok(/answerStarted = false;\s*\n\s*let calls = null;/.test(api),
    'флаг answerStarted не сбрасывается на каждой итерации');
});

check('десктоп не сворачивает мысли при старте ответа', () => {
  const i = desk.indexOf("if (obj.type === 'delta' && obj.text)");
  assert.ok(i > 0, 'нет обработчика delta');
  const block = desk.slice(i, i + 420);
  assert.ok(!/S\.think\.open = false/.test(block),
    'блок «Думаю» по-прежнему сворачивается на первом же символе ответа');
});

check('мобильный не сворачивает мысли при старте ответа', () => {
  const i = mob.indexOf('function collapseThinkOnAnswerStart');
  assert.ok(i > 0, 'нет collapseThinkOnAnswerStart');
  const block = mob.slice(i, i + 420);
  assert.ok(!/think\.open = false/.test(block),
    'на мобильном мысли сворачиваются при старте ответа');
});

console.log('\n=== 4. ПОИСК ПО СКЛАДУ: ТОВАРЫ + ОБОРУДОВАНИЕ ===');

check('инструмент search_market объявлен, в реестре и имеет обработчик', () => {
  assert.ok(/name: 'search_market'/.test(tools), 'нет DEFS search_market');
  assert.ok(/async search_market\(db, user, args\)/.test(tools), 'нет HANDLER search_market');
  assert.ok(/name: 'search_market'/.test(registry), 'search_market не в реестре');
  assert.ok(/require\('\.\/warehouse-market'\)/.test(tools), 'не использует общий сервис маркетплейса');
});

check('чтение через crm_call не считается записью (ложная «служебная проверка»)', () => {
  const i = tools.indexOf('function isWriteCall(');
  const block = tools.slice(i, i + 1200);
  assert.ok(/findByPath/.test(block), 'crm_call по path не разбирается');
  assert.ok(/m !== 'GET' && m !== 'HEAD'/.test(block), 'метод без id/path не учитывается');
});

console.log('\n=== 5. ВЫПАДАЮЩИЙ СПИСОК И КНОПКА «СКАЧАТЬ» ===');

check('группа «Файлы (N)» раскрывается кликом', () => {
  assert.ok(/data-mca-file-group/.test(desk), 'нет маркера группы файлов');
  assert.ok(/closest\('\[data-mca-file-group\]'\)/.test(desk), 'нет обработчика клика по группе файлов');
  assert.ok(/fileGroupOpen/.test(desk), 'нет состояния fileGroupOpen');
});

check('в выпадающем списке «Созданные» есть «Скачать» и стили', () => {
  assert.ok(/data-mca-created-dl/.test(desk), 'нет кнопки «Скачать» в списке созданных');
  assert.ok(/data-mca-created-open/.test(desk), 'нет кнопки «Открыть» в списке созданных');
  assert.ok(/\.mca-ctx-btn\{/.test(desk), 'нет стилей кнопок в выпадающем списке');
  assert.ok(/closest\('\[data-mca-created-dl\]'\)/.test(desk), 'нет обработчика «Скачать»');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
