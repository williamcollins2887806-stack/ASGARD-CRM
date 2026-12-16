'use strict';
/**
 * V544-fix4 (03.12.2026): разбор позиций счёта, где pdf-parse СКЛЕИВАЕТ столбцы.
 *
 * Реальный случай (Морозов, счёт ЛЕ МОНЛИД): pdf-parse отдаёт
 *   «1 шт.2 734,00222 734,00»   = 1 | шт. | 2 734,00 | 22 | 2 734,00
 * без единого пробела между столбцами. Старый парсер такую строку не видел,
 * шёл эвристикой, склеивал цену с количеством и давал 222 734 ₽ вместо 2 734 ₽.
 * Итог: сумма позиций 227 300 против 6 235 в счёте → отправка блокировалась.
 *
 * Запуск: node tests/invoice-lines-glued.test.js
 */
const assert = require('assert');
const { extractInvoiceLines } = require('../src/services/invoice-extract');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); } };
const sum = (ls) => ls.reduce((s, l) => s + (Number(l.sum) || 0), 0);

// ── 1. Реальная выдержка из счёта ЛЕ МОНЛИД (как отдаёт pdf-parse) ─────────
const REAL = `NoПримерАртикулНаименование товара, услугиКол-воЦена (₽/шт)НДС (%)Сумма (₽)
111873640Din рейка 200 мм оцинкованная
2 шт.38,002276,00
211873659Din рейка 300 мм оцинкованная
2 шт.45,002290,00
384509369
Автоматический выключатель Dekraft
3 шт.312,0022936,00
484509372
Автоматический выключатель Dekraft
1 шт.325,0022325,00
582465539
Systeme Electric ЩРН-П-24 24 модуля
1 шт.2 734,00222 734,00
684509370
Автоматический выключатель Dekraft
3 шт.301,0022903,00
784509370
Автоматический выключатель Dekraft
1 шт.1 171,00221 171,00`;

console.log('=== 1. Склеенные столбцы разбираются ===');
const lines = extractInvoiceLines(REAL);
ok('позиции найдены', lines.length >= 5, `${lines.length}`);
ok('цены НЕ склеены с количеством',
  lines.every((l) => Number(l.unit_price) < 10000),
  lines.map((l) => l.unit_price).join(', '));
ok('нет астрономической суммы 222 734',
  !lines.some((l) => Number(l.sum) > 100000),
  lines.map((l) => l.sum).join(', '));
ok('позиция «ЩРН-П-24» = 2 734 × 1, а не 222 734',
  lines.some((l) => Number(l.unit_price) === 2734 && Number(l.quantity) === 1),
  JSON.stringify(lines.find((l) => /ЩРН/.test(l.name)) || null));
ok('сумма позиций сходится со счётом (6 235)',
  Math.abs(sum(lines) - 6235) < 0.02 || Math.abs(sum(lines) - 5110.66) < 0.02,
  sum(lines).toFixed(2));

console.log('\n=== 2. Арифметика каждой позиции (qty × price = sum) ===');
let arithOk = true;
for (const l of lines) {
  const calc = Number(l.quantity) * Number(l.unit_price);
  if (Math.abs(calc - Number(l.sum)) > 0.02) {
    arithOk = false;
    console.log(`     расхождение: ${l.name} — ${l.quantity} × ${l.unit_price} = ${calc}, а sum=${l.sum}`);
  }
}
ok('во всех строках qty × price = sum', arithOk);

console.log('\n=== 3. Не ломает прежние форматы ===');
// Простые строки с пробелами (паттерны A/B) должны продолжать работать.
const SIMPLE = 'Шуруп 4×40 100 шт 2.50 250.00';
const simple = extractInvoiceLines(SIMPLE);
ok('формат «наименование qty unit price sum» не сломан', simple.length === 1,
  JSON.stringify(simple[0] || null));
// Табличный формат с «|» (Wildberries/Ozon).
const PIPE = '| 1 | Жидкий ключ ВАЛЕРА, 650 мл | 6 | шт | 590.00 | 22% | 3 540.00 |';
const pipe = extractInvoiceLines(PIPE);
ok('формат с «|» не сломан', pipe.length === 1 && Number(pipe[0].sum) === 3540,
  JSON.stringify(pipe[0] || null));

console.log('\n=== 4. Битый текстовый слой: мусор отброшен, законная строка оставлена ===');
const { dropBrokenLines } = require('../src/services/invoice-extract');
// #471 БАП Хромдет: псевдографика в PDF даёт «позицию» без цены и количества.
const junk = [{ name: 'оDмление копии паcl]орта СИ', sum: 500, quantity: null, unit_price: null }];
ok('битая строка удалена', dropBrokenLines(junk, 71248).length === 0);
// НЕ мусор: законные сводные строки (сумма = сумме счёта, имя осмысленное).
const legit = [{ name: 'Лицензионное вознаграждение за право использования', sum: 5000, quantity: null, unit_price: null }];
ok('«Лицензионное вознаграждение» НЕ удалено', dropBrokenLines(legit, 5000).length === 1);
const prepay = [{ name: 'Предоплата за услуги комплексного питания (обед) руб', sum: 741150, quantity: null, unit_price: null }];
ok('«Предоплата за питание» НЕ удалена', dropBrokenLines(prepay, 741150).length === 1);
ok('чужая сумма → удалено', dropBrokenLines([{ name: 'Строка', sum: 500 }], 71248).length === 0);
ok('нормальные позиции целы',
  dropBrokenLines([{ name: 'Рейка', quantity: 2, unit_price: 38, sum: 76 }], 76).length === 1);

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
process.exitCode = fail ? 1 : 0;
