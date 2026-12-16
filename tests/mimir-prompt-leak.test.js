'use strict';
/**
 * Живой прогон фильтра утечки промпта на РЕАЛЬНЫХ фразах из переписки
 * (скриншот 03.12.2026, mobile). Функция не экспортируется, поэтому
 * вынимаем её текст из исходника и исполняем — так проверяем именно
 * то, что уехало на прод, а не копию логики в тесте.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src', 'routes', 'mimir_chat_api.js');
const src = fs.readFileSync(SRC, 'utf8');

// Вырезаем три функции подряд и исполняем в песочнице.
function grab(name) {
  const i = src.indexOf('function ' + name);
  if (i < 0) throw new Error('нет функции ' + name);
  // Ищем конец по балансу скобок, начиная с первой { после имени.
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(i, j + 1);
    }
  }
  throw new Error('не закрыта ' + name);
}

const code = [grab('looksRussian'), grab('looksLikePromptLeak'), grab('russianOnly')].join('\n');
const sandbox = { module: { exports: {} } };
vm.createContext(sandbox);
vm.runInContext(code + '\nmodule.exports = { russianOnly };', sandbox);
const { russianOnly } = sandbox.module.exports;

const CASES = [
  // [входная фраза, должно ли остаться что-то осмысленное]
  ['Это штатная возможность — у тебя есть инструмент generate_image.', false],
  ['Не отказывай и не читай лекций: вызови инструмент и пришли картинку в чат.', false],
  ['So I should call generate_image with style:diagram.', false],
  ['I need to call generate_image now.', false],
  ['Let me check the documents first.', false],
  // Нормальные мысли — должны ОСТАТЬСЯ.
  ['Смотрю ведомость объёмов по тендеру 2218.', true],
  ['Статус пустой у 156 — вероятно tender_status.', true],
  ['Считаю стоимость работ по позициям.', true],
  ['Нужно уточнить у РП срок сдачи.', true]
];

let bad = 0;
for (const [text, shouldStay] of CASES) {
  const out = russianOnly(text);
  const has = !!out.trim();
  const ok = has === shouldStay;
  if (!ok) bad += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + JSON.stringify(text.slice(0, 60))
    + ' → ' + (has ? 'оставлено' : 'вырезано') + ' («' + out.slice(0, 40) + '»)');
}

console.log('\n=== ИТОГ ===');
console.log(bad ? `ПРОВАЛОВ: ${bad}` : `ВСЁ ЗЕЛЁНОЕ: ${CASES.length} проверок`);
process.exit(bad ? 1 : 0);
