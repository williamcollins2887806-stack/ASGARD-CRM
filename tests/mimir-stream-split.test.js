'use strict';
// Проверка разбиения reasoning на фразы — на живом слитном тексте DeepSeek.
const fs = require('fs');
const vm = require('vm');
const path = require('path');

// Достаём splitReasoning из файла чата: он внутри IIFE, поэтому вырезаем
// функцию регэкспом — иначе до неё не добраться.
const src = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');

const start = src.indexOf('function splitReasoning');
if (start < 0) { console.log('splitReasoning не найдена'); process.exit(1); }
// Ищем закрывающую скобку функции по балансу.
let i = src.indexOf('{', start);
let depth = 0;
let end = -1;
for (; i < src.length; i += 1) {
  if (src[i] === '{') depth += 1;
  else if (src[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
}
const fnSrc = src.slice(start, end);

const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(fnSrc, sandbox);
const splitReasoning = sandbox.splitReasoning;

// ── Живой случай: так DeepSeek пишет без точек ─────────────────────────
const cases = [
  {
    name: 'слитный текст с точками',
    text: 'Смотрю данные по сотруднику. Нашёл работу номер одиннадцать. Считаю суммы.',
    min: 3
  },
  {
    name: 'слитный БЕЗ точек (главный дефект)',
    text: 'нужно посмотреть что там по этому сотруднику и потом посчитать суммы по работе '
      + 'и ещё проверить выплаты которые были раньше а потом уже собирать отчёт в word '
      + 'и присылать его в чат чтобы человек посмотрел всё это внимательно',
    min: 2
  },
  {
    name: 'с переносами строк',
    text: 'Первая мысль про данные\n\nВторая мысль про расчёт\n\nТретья про отчёт',
    min: 3
  },
  {
    name: 'один короткий текст',
    text: 'Привет',
    min: 1
  },
  {
    name: 'пустой',
    text: '',
    min: 0
  }
];

let pass = 0;
let fail = 0;
for (const c of cases) {
  const parts = splitReasoning(c.text);
  const ok = parts.length >= c.min;
  console.log((ok ? 'PASS ' : 'FAIL ') + c.name + ' → фраз: ' + parts.length
    + (ok ? '' : ' (ожидалось ≥ ' + c.min + ')'));
  if (ok) pass += 1; else fail += 1;
  if (parts.length && parts.length <= 6) {
    parts.forEach((p, i) => console.log('    ' + (i + 1) + ') ' + String(p).slice(0, 80)));
  }
}

// Главная проверка: длинный слитный текст должен дать несколько фраз,
// а не одну простыню.
const long = splitReasoning(cases[1].text);
const maxLen = Math.max.apply(null, long.map((p) => p.length));
console.log('\nсамая длинная фраза: ' + maxLen + ' симв.');
if (maxLen > 200) {
  console.log('FAIL слитный текст остался простынёй');
  fail += 1;
} else {
  console.log('PASS слитный текст порезан на читаемые фразы');
  pass += 1;
}

// ── Границы реплик задаёт СЕРВЕР (02.12.2026) ───────────────────────────
// Раньше клиент сам резал reasoning через `splitReasoning` и склеивал
// куски через пробел. Именно это давало рваные слова «Собра ть», «фай л»
// и обрывки фраз: граница куска стрима приходится посреди слова.
//
// Теперь границу фразы определяет сервер (`shouldFlushSay`/`flushSay` в
// mimir_chat_api.js): он режет по концу предложения и по границе слова.
// Клиент рисует готовый текст как одну реплику.
//
// Поэтому проверяем не «клиент вызывает splitReasoning», а контракт:
//   1. клиент НЕ режет фразу повторно (иначе двойное дробление);
//   2. клиент не склеивает через пробел (иначе рваные слова);
//   3. сервер режет по границе слова и конца предложения.
const pushSaySrc = (() => {
  const s = src.indexOf('function pushSay');
  if (s < 0) return '';
  let i2 = src.indexOf('{', s);
  let d = 0;
  for (; i2 < src.length; i2 += 1) {
    if (src[i2] === '{') d += 1;
    else if (src[i2] === '}') { d -= 1; if (d === 0) return src.slice(s, i2 + 1); }
  }
  return '';
})();

if (!/splitReasoning\s*\(/.test(pushSaySrc)) {
  console.log('PASS клиент не режет фразу повторно (границы задаёт сервер)');
  pass += 1;
} else {
  console.log('FAIL клиент всё ещё режет фразу через splitReasoning — двойное дробление');
  fail += 1;
}

if (!/text \+= ' ' \+/.test(pushSaySrc) && !/last\.text \+=/.test(pushSaySrc)) {
  console.log('PASS клиент не склеивает через пробел (слова не рвутся)');
  pass += 1;
} else {
  console.log('FAIL склейка через пробел вернулась — «Собра ть», «фай л»');
  fail += 1;
}

const apiSrc = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
const hasServerCut = /const shouldFlushSay = /.test(apiSrc)
  && /\.!\?…\]/.test(apiSrc) && /flushSay/.test(apiSrc);
console.log((hasServerCut ? 'PASS ' : 'FAIL ') + 'сервер режет фразу по концу предложения');
if (hasServerCut) pass += 1; else fail += 1;

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
