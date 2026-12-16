'use strict';
/**
 * Проверка классификатора /confirm: отказы в свободной форме не должны
 * считаться успехом (дефект 18.11.2026, FAIL-5).
 */
const fs = require('fs');

const src = fs.readFileSync('src/routes/mimir_chat_api.js', 'utf8');
const lines = src.split('\n');
const start = lines.findIndex((l) => l.startsWith('function classifyToolOutcome'));
if (start < 0) { console.log('FAIL: функция не найдена'); process.exit(1); }

// Вырезаем функцию по балансу фигурных скобок, пропуская строковые
// литералы и комментарии. Поиск `}` в нулевой колонке не работает:
// внутри есть объектные литералы и шаблонные строки, из-за чего «конец»
// находился не там (ломалось после правок 18.11.2026).
function grabFunction(fromLine) {
  let depth = 0;
  let started = false;
  let quote = null;
  let esc = false;
  const out = [];
  for (let i = fromLine; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '/' && line[j + 1] === '/') break;
      if (ch === '{') { depth++; started = true; }
      else if (ch === '}') { depth--; if (started && depth === 0) return out.join('\n'); }
    }
  }
  return null;
}
const body = grabFunction(start);
if (!body) { console.log('FAIL: не сбалансировано'); process.exit(1); }

// eslint-disable-next-line no-new-func
const cls = new Function(body + '; return classifyToolOutcome;')();

const cases = [
  // Свободная форма — раньше давала ok, теперь error
  ['ТКП по тендеру #5: не найдено', 'error'],
  ['Сессия abc (calc_plan): смета не собрана — нет объёмов работ', 'error'],
  ['Сессия abc: смета есть, но итогов в ней нет (ни себестоимости, ни цены)', 'error'],
  ['Счета по работе #7: не найдено', 'error'],
  ['Письмо не создано — нет адресата', 'error'],
  ['нет доступа к тендеру #2170', 'error'],
  // Форма с двоеточием — работала и раньше
  ['не удалось: нет доступа', 'error'],
  ['не найдено: тендер', 'error'],
  // Нормальные ответы не должны пострадать
  ['{"ok":true,"tkp_id":5}', 'ok'],
  ['Счета по работе #7: 3 счёта на 1 200 000 ₽', 'ok'],
  ['Документы тендера #2170: 6 файлов', 'ok'],
  ['{"status":"not_implemented","message":"вручную"}', 'not_implemented'],
  ['{"status":"requires_confirm"}', 'requires_confirm'],
  // Длинный отчёт со словом «не найдено» внутри — не отказ
  ['Обзор: ' + 'анализ выполнен, замечаний нет. '.repeat(80) + 'не найдено расхождений', 'ok']
];

let pass = 0;
let fail = 0;
for (const [text, want] of cases) {
  const got = cls(text).kind;
  if (got === want) {
    pass++;
    console.log('PASS [' + got + '] ' + text.slice(0, 60).replace(/\n/g, ' '));
  } else {
    fail++;
    console.log('FAIL ожидалось ' + want + ', получено ' + got + ' — ' + text.slice(0, 60));
  }
}
console.log('\nитог: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
