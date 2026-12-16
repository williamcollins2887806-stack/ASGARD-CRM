'use strict';
/**
 * Проверка человеческого описания карточек подтверждения.
 *
 * Критерий приёмки заказчика: в карточке НЕ ДОЛЖНО быть кода, латиницы и
 * служебных полей. РП должен читать «Объём → 4 000 труб», а не
 * `{"patch":{"volume":4000,"unit":"tubes"}}`.
 */
const fs = require('fs');

const src = fs.readFileSync('src/routes/mimir_chat_api.js', 'utf8');
const lines = src.split('\n');

// Вырезаем функцию по балансу фигурных скобок, пропуская строковые
// литералы. Простой поиск `}` в нулевой колонке не работает: внутри
// `humanValue` есть объектные литералы и шаблонные строки, из-за чего
// «конец функции» находился не там.
function grab(startNeedle) {
  const s = lines.findIndex((l) => l.startsWith(startNeedle));
  if (s < 0) throw new Error('не найдено: ' + startNeedle);

  let depth = 0;
  let started = false;
  let quote = null;      // текущая кавычка: ' " `
  let esc = false;
  const out = [];

  for (let i = s; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
      // Комментарий до конца строки — скобки внутри не считаем.
      if (ch === '/' && line[j + 1] === '/') break;
      if (ch === '{') { depth++; started = true; }
      else if (ch === '}') {
        depth--;
        if (started && depth === 0) return out.join('\n');
      }
    }
  }
  throw new Error('не сбалансировано: ' + startNeedle);
}

function grabConst(name) {
  const start = src.indexOf('const ' + name + ' = ');
  if (start < 0) throw new Error('не найдено: ' + name);
  const open = src.indexOf('{', start);
  const close = src.indexOf('\n};', open);
  if (open < 0 || close < 0) throw new Error('не сбалансировано: ' + name);
  return 'const ' + name + ' = ' + src.slice(open, close + 2);
}

const block = [
  grab('function confirmTitle'),
  grab('function confirmActions'),
  grabConst('FIELD_LABELS'),
  grabConst('VALUE_LABELS'),
  grab('function humanNum'),
  grab('function humanValue'),
  grab('function confirmDetails')
].join('\n');

// eslint-disable-next-line no-new-func
const api = new Function(block + '; return { confirmDetails, confirmTitle, confirmActions };')();

const cases = [
  {
    name: 'patch_position',
    args: {
      session_uid: '78343f5d-69f4-4edf-8f1d-51d528099817',
      position_id: '1',
      patch: { volume: 4000, unit: 'tubes', technology: '20 теплообменных элементов' }
    },
    mustHave: ['Объём', '4 000', 'труб'],
    mustNotHave: ['session_uid', 'position_id', '78343f5d', '{', '}', 'tubes']
  },
  {
    name: 'send_tkp',
    args: { tkp_id: 3115, email: 'zakaz@nlmk.ru', with_signature: true },
    mustHave: ['3115', 'zakaz@nlmk.ru', 'необратимо'],
    mustNotHave: ['{', '}', 'with_signature']
  },
  {
    name: 'edit_finance',
    args: { session_uid: 'x', patch: { margin_pct: 30, discount_pct: 10 } },
    mustHave: ['Маржа', '30 %', 'Скидка', '10 %'],
    mustNotHave: ['session_uid', 'margin_pct', 'discount_pct']
  },
  {
    name: 'make_tkp',
    args: { tender_id: 2161, mode: 'short' },
    mustHave: ['Тендер', '2161', 'краткое'],
    mustNotHave: ['mode', 'short', '{']
  },
  {
    name: 'send_letter',
    args: { subject: 'Запрос ТЗ', to_email: 'a@b.ru', kind: 'official', body: 'Просим направить ТЗ.' },
    mustHave: ['Запрос ТЗ', 'a@b.ru', 'официальное'],
    mustNotHave: ['{', '}', 'kind']
  },
  {
    name: 'make_excel',
    args: { kind: 'smeta', tender_id: 2161 },
    mustHave: ['смета', '2161'],
    mustNotHave: ['kind', '{']
  }
];

let pass = 0;
let fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label + (extra ? ' — ' + extra : '')); }
}

for (const c of cases) {
  const d = api.confirmDetails(c.name, c.args);
  const text = [d.summary].concat(d.lines.map((l) => l.k + ': ' + l.v)).join('\n');
  check(typeof d.summary === 'string' && d.summary.length > 3,
    c.name + ': есть строка сути', d.summary);
  check(Array.isArray(d.lines) && d.lines.length > 0,
    c.name + ': есть поля', 'строк ' + d.lines.length);
  for (const bad of c.mustNotHave) {
    check(text.indexOf(bad) < 0, c.name + ': нет «' + bad + '»', text.slice(0, 120));
  }
  for (const good of c.mustHave) {
    check(text.indexOf(good) >= 0, c.name + ': есть «' + good + '»', text.slice(0, 160));
  }
}

// Проверка кнопок: отправка — «Отправить», а не «Создать».
check(api.confirmActions('send_tkp')[0] === 'Отправить', 'send_tkp: кнопка «Отправить»');
check(api.confirmActions('send_letter')[0] === 'Отправить', 'send_letter: кнопка «Отправить»');
check(api.confirmActions('make_tkp')[0] === 'Создать', 'make_tkp: кнопка «Создать»');
check(api.confirmActions('edit_finance')[0] === 'Применить', 'edit_finance: кнопка «Применить»');

// Никакой латиницы в итоговом тексте (кроме e-mail и номеров)
const d2 = api.confirmDetails('patch_position', cases[0].args);
const all = [d2.summary].concat(d2.lines.map((l) => l.k + ' ' + l.v)).join(' ');
const latinWords = (all.match(/[A-Za-z_]{4,}/g) || []);
check(latinWords.length === 0, 'описание позиции без латинских слов', latinWords.join(', '));

console.log('\nитог: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
