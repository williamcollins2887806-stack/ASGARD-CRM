'use strict';
/**
 * D-556 / D-557 / D-559 (12.12.2026): бэкфилл позиций не должен писать
 * частичный разбор, обязан читать Excel и не терять строки с артикулами.
 *
 * Реальные случаи, из-за которых конвейер 12.12.2026 дал 3 FAIL:
 *   • #585 ООО «ТК РИМ»: в PDF 12 позиций, старый `parseLines` (порог «букв
 *     не меньше половины наименования») вернул 1 → в заявку ушло 18 300 ₽ при
 *     счёте 111 900 ₽, и счёт застрял в `items_sum_mismatch` навсегда;
 *   • #587 ООО «ИНФИНИТ»: счёт пришёл книгой .xlsx, `readDocText` умел только
 *     PDF → 0 позиций; `exceljs` на этом файле падает на drawing-якорях.
 *
 * Фикстуры — настоящие файлы поставщиков в tests/fixtures/pipeline-2026-12-12.
 *
 * Запуск: node tests/backfill-lines-no-partial.test.js
 */
const fs = require('fs');
const path = require('path');

const { parseLines, readDocText } = require('../src/services/backfill-lines');
const { parseProcurementExcel, parseWithSheetJs } = require('../src/utils/excel-parser');
const { checkItemsVsAmount } = require('../src/services/invoice-items-check');

const FIX = path.join(__dirname, 'fixtures', 'pipeline-2026-12-12', 'uploads', 'doc-hub');
const hasFix = fs.existsSync(FIX);

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};
const sum = (ls) => ls.reduce((s, l) => s + (Number(l.sum) || 0), 0);
const fileOf = (prefix) => (hasFix ? fs.readdirSync(FIX).find((f) => f.startsWith(prefix)) : null);

(async () => {
  console.log('=== 1. Позиции с артикулами не отбрасываются (класс #585) ===');
  if (!hasFix) {
    console.log('  SKIP  фикстуры не найдены: ' + FIX);
  } else {
    const t = readDocText(path.join(FIX, fileOf('doc_2443_')));
    const lines = parseLines(t.text);
    ok('ТК РИМ: найдено 12 позиций из 12', lines.length === 12, `${lines.length}`);
    ok('ТК РИМ: сумма позиций = 111 900,00', Math.abs(sum(lines) - 111900) < 0.02, sum(lines).toFixed(2));
    ok('ТК РИМ: строка с артикулом 6234 присутствует',
      lines.some((l) => /6234/.test(l.name) || /фуфайка/.test(l.name)),
      lines.length ? lines[0].name.slice(0, 40) : '—');
  }

  console.log('\n=== 2. Excel-счёт читается, exceljs не валит разбор (класс #587) ===');
  if (!hasFix) {
    console.log('  SKIP  фикстуры не найдены');
  } else {
    const buf = fs.readFileSync(path.join(FIX, fileOf('doc_2445_')));
    const direct = parseWithSheetJs(buf);
    ok('SheetJS: 1 позиция', direct.length === 1, `${direct.length}`);
    ok('SheetJS: 4 x 25 130 = 100 520',
      direct[0] && direct[0].quantity === 4 && direct[0].unit_price === 25130,
      direct[0] ? `${direct[0].quantity} x ${direct[0].unit_price}` : '—');

    let viaApi = [];
    try { viaApi = await parseProcurementExcel(buf); } catch (e) { viaApi = []; }
    ok('parseProcurementExcel: фолбэк вернул позицию', viaApi.length === 1, `${viaApi.length}`);

    const r = readDocText(path.join(FIX, fileOf('doc_2445_')));
    ok('readDocText читает .xlsx (D-559)', r.src === 'xlsx', r.src);
    const xLines = parseLines(r.text);
    ok('из Excel разобрана позиция на 100 520',
      xLines.length === 1 && Math.abs(sum(xLines) - 100520) < 0.02,
      `${xLines.length} / ${sum(xLines).toFixed(2)}`);
  }

  console.log('\n=== 3. Негативный контроль: частичный разбор НЕ проходит гейт (D-556) ===');
  // Ровно тот разбор, что старый бэкфилл записал в #585: 1 строка из 12.
  const partialText = '    12 Рес702R       Респиратор спиротек VS2300VR      100   шт   183,00   22%   3 300,00   18 300,00';
  const partial = parseLines(partialText);
  ok('парсер видит одну позицию', partial.length === 1, `${partial.length}`);
  const bad = checkItemsVsAmount({ line_items_json: partial, amount: 111900, vat_amount: 20178.69 });
  ok('гейт блокирует частичный разбор', bad.ok === false, `${bad.items_sum} vs ${bad.amount}`);
  ok('код причины — items_sum_mismatch', bad.code === 'items_sum_mismatch', String(bad.code));

  console.log('\n=== 4. Гейт пропускает корректный разбор ===');
  if (hasFix) {
    const t = readDocText(path.join(FIX, fileOf('doc_2443_')));
    const good = parseLines(t.text);
    const g = checkItemsVsAmount({ line_items_json: good, amount: 111900, vat_amount: 20178.69 });
    ok('полный разбор (12 позиций) проходит гейт', g.ok === true, `${g.items_sum}`);
  }

  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: BACKFILL-LINES OK' : '  ИТОГ: ЕСТЬ ПРОВАЛЫ');
  process.exit(fail === 0 ? 0 : 1);
})();
