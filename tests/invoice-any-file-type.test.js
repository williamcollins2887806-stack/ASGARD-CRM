'use strict';
/**
 * 04.12.2026 (заказчик): «Ворд и эксель файлы нельзя согласовать — модалка их
 * не видит ни в телефоне, ни на компе. Сделай, чтобы любой тип файла
 * обрабатывался».
 *
 * Дефект был НЕ в валидаторе загрузки (он принимал .doc/.docx/.xls/.xlsx), а в
 * РАЗБОРЕ и в списках типов на фронтах. Здесь проверяем МАШИННО оба уровня:
 *
 *   A. Фронты реально предлагают Word/Excel в диалоге выбора файла.
 *   B. Бэкенд извлекает текст и поля из настоящих docx/xlsx/txt.
 *   C. Счёт из Word/Excel проходит гейты: позиции сходятся с суммой.
 *   D. Нечитаемый файл не теряется: отказ приходит с причиной, а не 500/415.
 *
 * Запуск: node tests/invoice-any-file-type.test.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/**
 * Код без комментариев. Нужно, чтобы поиск «старого узкого accept» не совпадал
 * с комментарием, где этот старый список описан словами (дефект первого прогона
 * этого же теста: 2 ложных FAIL).
 */
const codeOnly = (src) => String(src)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*(\/\/|\*)/.test(line))
  .join('\n');

/* ══════════ A. Фронты: Word/Excel в списке типов ══════════ */
console.log('=== A. Фронты предлагают любой тип файла ===');

const batch = read('public/assets/js/procurement-batch.js');
ok('десктоп: FILE_ACCEPT объявлен', /const FILE_ACCEPT = \[/.test(batch));
ok('десктоп: в accept есть .docx', /FILE_ACCEPT[\s\S]{0,400}'\.docx'/.test(batch));
ok('десктоп: в accept есть .xlsx', /FILE_ACCEPT[\s\S]{0,400}'\.xlsx'/.test(batch));
ok('десктоп: в accept есть .pdf', /FILE_ACCEPT[\s\S]{0,400}'\.pdf'/.test(batch));
ok('десктоп: поле загрузки берёт accept из FILE_ACCEPT',
  /<input type="file" id="pbm-file"[^>]*accept="\$\{FILE_ACCEPT\}"/.test(batch));
ok('десктоп: поле замены файла тоже', /id="pbm-replace"[^>]*accept="\$\{FILE_ACCEPT\}"/.test(batch));
ok('десктоп: фильтр addFiles пропускает docx', /FILE_EXT_RE/.test(batch) && /docx\?/.test(batch));
ok('десктоп: старого узкого accept больше нет',
  !/accept="\.pdf,\.png,\.jpg,\.jpeg,\.webp"/.test(codeOnly(batch)));
ok('десктоп: подсказка упоминает Word и Excel',
  /FILE_HINT = '[^']*Word[^']*Excel/.test(batch));
ok('десктоп: ответ ok:false не превращается в «Ошибка»',
  /rec\.ok === false/.test(batch) && /readError/.test(batch));

const mobileUpload = read('public/mobile-app/src/pages/my-requests/InvoiceUploadSheet.jsx');
ok('телефон: FILE_ACCEPT объявлен', /const FILE_ACCEPT = \[/.test(mobileUpload));
ok('телефон: в accept есть .docx', /FILE_ACCEPT[\s\S]{0,400}'\.docx'/.test(mobileUpload));
ok('телефон: в accept есть .xlsx', /FILE_ACCEPT[\s\S]{0,400}'\.xlsx'/.test(mobileUpload));
ok('телефон: поле выбора берёт accept из FILE_ACCEPT',
  /accept=\{FILE_ACCEPT\}/.test(mobileUpload));
ok('телефон: старого узкого accept больше нет',
  !/accept="\.pdf,\.png,\.jpg,\.jpeg,\.webp,image\/\*"/.test(codeOnly(mobileUpload)));
ok('телефон: фильтр addFiles пропускает docx', /FILE_EXT_RE\.test\(f\.name/.test(mobileUpload));
ok('телефон: есть баннер «прочитан не полностью»', /readError && \(/.test(mobileUpload));
ok('телефон: ok:false не превращается в «Ошибка»', /rec && rec\.ok === false/.test(mobileUpload));

const mobileProc = read('public/mobile-app/src/pages/Procurement.jsx');
ok('телефон (закупки): accept включает Word и Excel',
  /INVOICE_FILE_ACCEPT = '[^']*\.docx[^']*\.xlsx/.test(mobileProc));
ok('телефон (закупки): Word идёт файлом на сервер, а не в OCR-картинку',
  /INVOICE_FILE_RE\.test\(file\.name\)/.test(mobileProc));

const procPage = read('public/assets/js/procurement-page.js');
ok('десктоп (одиночный счёт): accept включает .docx/.xlsx',
  /id="sp-file" accept="[^"]*\.docx[^"]*\.xlsx/.test(procPage));

/* ══════════ B. Бэкенд: извлечение текста из настоящих файлов ══════════ */
console.log('\n=== B. Бэкенд читает Word / Excel / текст ===');

const piRoute = read('src/routes/payment-invoices.js');
ok('нет тупика unsupported_type в фоновом распознавании',
  !/return \{ ok: false, reason: 'unsupported_type' \}/.test(piRoute));
ok('фоновое распознавание зовёт единый экстрактор',
  /require\('\.\.\/services\/invoice-doc-text'\)/.test(piRoute));
ok('узнавание НЕ считает «всё, что не PDF» картинкой',
  !/const mime = \/\\\.png\$\//.test(piRoute));

const procRoute = read('src/routes/procurement.js');
ok('закупки: счёт читается единым экстрактором',
  /invoice-doc-text/.test(procRoute));

const docTextSrc = read('src/services/invoice-doc-text.js');
ok('экстрактор поддерживает docx', /ext === '\.docx'/.test(docTextSrc));
ok('экстрактор поддерживает xlsx/xls', /ext === '\.xlsx'/.test(docTextSrc) && /ext === '\.xls'/.test(docTextSrc));
ok('экстрактор поддерживает старый .doc', /ext === '\.doc'/.test(docTextSrc));
ok('экстрактор поддерживает rtf/txt/ods', /\.rtf/.test(docTextSrc) && /\.ods/.test(docTextSrc));
ok('экстрактор умеет архивы', /textFromArchive/.test(docTextSrc));
ok('экстрактор умеет неизвестное расширение с текстом', /isProbablyText/.test(docTextSrc));
ok('Word собирается из HTML, а не построчно из extractRawText',
  /convertToHtml/.test(docTextSrc) && /htmlToStructuredText/.test(docTextSrc));

/* ══════════ C/D. Живая проверка на реальных файлах ══════════ */
console.log('\n=== C. Реальные файлы: текст → поля → позиции ===');

const docText = require('../src/services/invoice-doc-text');
const { extractInvoice } = require('../src/services/invoice-extract');
const { checkItemsVsAmount } = require('../src/services/invoice-items-check');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invany-'));

/** Тестовый счёт: 2 позиции, итого 19 000, НДС 3 166,67. */
async function makeDocx() {
  const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell } = require('docx');
  const cell = (t) => new TableCell({ children: [new Paragraph(String(t))] });
  const row = (cells) => new TableRow({ children: cells.map(cell) });
  const doc = new Document({
    sections: [{
      children: [
        new Paragraph({ children: [new TextRun('СЧЕТ на оплату № 145 от 02.12.2026')] }),
        new Paragraph({ children: [new TextRun('Поставщик: ООО РОМАШКА, ИНН 7701234567')] }),
        new Paragraph(''),
        new Table({
          rows: [
            row(['№', 'Наименование', 'Ед.', 'Кол-во', 'Цена', 'Сумма']),
            row(['1', 'Дрель аккумуляторная Makita DDF482', 'шт', '2', '8000,00', '16000,00']),
            row(['2', 'Бур SDS-plus 8x160', 'шт', '10', '300,00', '3000,00']),
          ],
        }),
        new Paragraph(''),
        new Paragraph('В том числе НДС 20%: 3 166,67'),
        new Paragraph('Всего к оплате: 19 000,00'),
      ],
    }],
  });
  const p = path.join(tmpDir, 'invoice.docx');
  fs.writeFileSync(p, await Packer.toBuffer(doc));
  return p;
}

async function makeXlsx() {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Счёт');
  ws.addRow(['СЧЕТ на оплату № 145 от 02.12.2026']);
  ws.addRow(['Поставщик: ООО РОМАШКА, ИНН 7701234567']);
  ws.addRow([]);
  ws.addRow(['№', 'Наименование', 'Ед.', 'Кол-во', 'Цена', 'Сумма']);
  ws.addRow(['1', 'Дрель аккумуляторная Makita DDF482', 'шт', 2, 8000, 16000]);
  ws.addRow(['2', 'Бур SDS-plus 8x160', 'шт', 10, 300, 3000]);
  ws.addRow([]);
  ws.addRow(['', 'Всего к оплате:', '', '', '', 19000]);
  const p = path.join(tmpDir, 'invoice.xlsx');
  await wb.xlsx.writeFile(p);
  return p;
}

(async () => {
  const docxPath = await makeDocx();
  const xlsxPath = await makeXlsx();

  for (const [label, file] of [['Word (.docx)', docxPath], ['Excel (.xlsx)', xlsxPath]]) {
    const r = await docText.extractInvoiceFileText(file, path.basename(file));
    ok(`${label}: текст извлечён`, r.ok && String(r.text || '').length > 40, `${(r.text || '').length} симв.`);
    const parsed = extractInvoice(r.text || '', { ownInn: '7736244785' });
    ok(`${label}: поставщик`, /РОМАШКА/.test(String(parsed.counterparty_name || '')), String(parsed.counterparty_name || '—'));
    ok(`${label}: сумма счёта`, Number(parsed.amount_gross) === 19000, String(parsed.amount_gross));
    ok(`${label}: номер и дата`, String(parsed.invoice_number || '') === '145' && String(parsed.invoice_date || '') === '2026-12-02',
      `${parsed.invoice_number} / ${parsed.invoice_date}`);
    ok(`${label}: позиции — 2, без обрывков`, Array.isArray(parsed.lines) && parsed.lines.length === 2,
      `${(parsed.lines || []).length}: ${(parsed.lines || []).map((l) => l.name).join('; ')}`);

    // Главное: гейт согласования не должен блокировать из-за разбора.
    const gate = checkItemsVsAmount({
      amount: parsed.amount_gross,
      vat_amount: parsed.vat_amount,
      line_items_json: parsed.lines || [],
    });
    ok(`${label}: гейт «позиции = сумма» зелёный`, gate.ok === true, gate.message || `сумма позиций ${gate.items_sum}`);
  }

  // Старый .txt в cp1251 (выгрузки 1С) — раньше давал ромбики.
  const txtPath = path.join(tmpDir, 'invoice_cp1251.txt');
  fs.writeFileSync(txtPath, require('iconv-lite').encode(
    'СЧЕТ на оплату № 145 от 02.12.2026\nПоставщик: ООО РОМАШКА\nВсего к оплате: 19 000,00', 'win1251'));
  const rt = await docText.extractInvoiceFileText(txtPath, 'invoice_cp1251.txt');
  ok('текст в cp1251 читается (не ромбики)', rt.ok && /РОМАШКА/.test(rt.text || ''), rt.engine);

  /* ══════════ D. Нечитаемое не теряется ══════════ */
  console.log('\n=== D. Отказы честные, файл не теряется ===');

  const emptyPath = path.join(tmpDir, 'empty.pdf');
  fs.writeFileSync(emptyPath, '');
  const re = await docText.extractInvoiceFileText(emptyPath, 'empty.pdf');
  ok('пустой файл → отказ с причиной', re.ok === false && re.reason === 'empty_file', re.reason);
  ok('пустой файл → понятный текст для человека',
    typeof re.message === 'string' && re.message.length > 20, re.message);

  const zipPath = path.join(tmpDir, 'noinvoice.zip');
  const AdmZip = require('adm-zip');
  const z = new AdmZip();
  z.addFile('readme.md', Buffer.from('не счёт'));
  fs.writeFileSync(zipPath, z.toBuffer());
  const rz = await docText.extractInvoiceFileText(zipPath, 'noinvoice.zip');
  ok('архив без счёта → отказ с причиной', rz.ok === false, rz.reason);
  ok('архив без счёта → текст про распаковку', /архив|Распакуйте/i.test(String(rz.message || '')), rz.message);

  const missPath = path.join(tmpDir, 'nope.docx');
  const rm = await docText.extractInvoiceFileText(missPath, 'nope.docx');
  ok('несуществующий файл → отказ, не исключение', rm.ok === false, rm.reason);

  // Превью неизвестного формата: PNG строится из текста (иначе фронты
  // показывали «Превью недоступно»).
  const png = await docText.renderTextPreviewPng('СЧЕТ на оплату № 145\nПоставщик: ООО РОМАШКА\nИтого: 19 000,00\nКириллица: Ёжик');
  ok('превью из текста — настоящий PNG',
    Buffer.isBuffer(png) && png.slice(1, 4).toString() === 'PNG', png ? png.length + ' байт' : 'null');

  // Роут превью отдаёт PNG/оригинал, а не 415 (иначе на всех трёх фронтах
  // Word/Excel выглядели «не приложенными»).
  ok('роут превью не отвечает 415 на не-PDF',
    !/Не удалось построить превью[\s\S]{0,80}code\(415\)/.test(piRoute) || /renderTextPreviewPng/.test(piRoute));
  ok('роут превью умеет отдать оригинал фолбэком', /safeContentType/.test(piRoute.slice(piRoute.indexOf('/preview/:id'))));

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ок */ }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.log('FATAL', e && e.stack);
  process.exit(1);
});
