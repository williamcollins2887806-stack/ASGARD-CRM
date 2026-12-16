'use strict';
/**
 * 05.12.2026 (заказчик): «предпросмотр ворд и эксель файлов сломан. просто
 * текст показывает а не превью эксель и ворд».
 *
 * Первая версия рендерила ИЗВЛЕЧЁННЫЙ ТЕКСТ. Для счёта этого мало: реквизиты
 * сверяют глазами по документу, а не по выжимке без таблиц и шапки.
 *
 * Проверяем МАШИННО:
 *   A. В коде есть рендер настоящего документа через LibreOffice (не только текст).
 *   B. На реальном Excel документ конвертируется и даёт картинку ЗАМЕТНО
 *      содержательнее текстового фолбэка (таблицы/линии/шапка).
 *   C. Роут превью пробует документ ПЕРВЫМ, а текст — фолбэком.
 *   D. Диагностика пишется в лог, а не «молча null» (так дефект и прятался).
 *
 * Запуск: node tests/invoice-preview-document.test.js
 * Требует LibreOffice; без него часть B пропускается с честной пометкой.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass += 1; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const codeOnly = (src) => String(src)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ══════════ A. Код ══════════ */
console.log('=== A. В коде есть рендер настоящего документа ===');

const svc = read('src/services/invoice-doc-text.js');
const svcCode = codeOnly(svc);

ok('есть функция renderDocumentPreviewPng', /function renderDocumentPreviewPng/.test(svcCode));
ok('конвертирует через LibreOffice в PDF', /'--convert-to',\s*'pdf'/.test(svcCode));
ok('рисует страницу через pdftoppm', /pdftoppm/i.test(svcCode));
ok('функция экспортирована', /renderDocumentPreviewPng/.test(svc.split('module.exports')[1] || ''));
ok('тихий catch заменён на диагностику', /soffice failed/.test(svcCode) && /рендер документа/.test(svcCode));

const route = read('src/routes/payment-invoices.js');
const routeCode = codeOnly(route);
ok('роут зовёт рендер документа', /renderDocumentPreviewPng/.test(routeCode));
ok('источник превью отдаётся заголовком', /X-Asgard-Preview-Source/.test(routeCode));
ok('текст оставлен фолбэком после документа',
  routeCode.indexOf('renderDocumentPreviewPng') < routeCode.indexOf('renderTextPreviewPng'),
  'порядок вызовов');

/* ══════════ B. Живой рендер ══════════ */
console.log('\n=== B. Реальный Excel → картинка документа ===');

const docText = require('../src/services/invoice-doc-text');
let lo = null;
try { lo = require('../src/services/libreoffice'); } catch (_) { /* нет модуля */ }
const loBin = lo && lo.findBinarySync();

// Готовим настоящий Excel с таблицей (exceljs — dev-зависимость).
let xlsxPath = null;
try {
  const ExcelJS = require('exceljs');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prevtest-'));
  xlsxPath = path.join(dir, 'Счёт_для_превью.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Счёт');
  ws.addRow(['СЧЕТ на оплату № 42 от 05.12.2026']);
  ws.addRow(['Поставщик: ООО ПРОВЕРКА ПРЕВЬЮ, ИНН 7701234567']);
  ws.addRow([]);
  ws.addRow(['№', 'Наименование', 'Кол-во', 'Цена', 'Сумма']);
  ws.addRow([1, 'Проверка превью документа', 2, 1500, 3000]);
  ws.addRow([2, 'Вторая строка таблицы', 1, 500, 500]);
  ws.addRow([]);
  ws.addRow(['', 'Итого:', '', '', 3500]);
  // Немного оформления: границы делают картинку содержательнее.
  ws.getRow(4).font = { bold: true };
  (async () => { await wb.xlsx.writeFile(xlsxPath); })();
} catch (_) { xlsxPath = null; }

(async () => {
  // Дать exceljs дописать файл
  await new Promise((r) => setTimeout(r, 400));

  if (!loBin) {
    console.log('  SKIP  LibreOffice недоступен — рендер документа проверить нельзя (это не FAIL)');
  } else if (!xlsxPath || !fs.existsSync(xlsxPath)) {
    ok('тестовый Excel создан', false, 'exceljs недоступен');
  } else {
    const t0 = Date.now();
    const real = await docText.renderDocumentPreviewPng(xlsxPath, path.basename(xlsxPath));
    const ms = Date.now() - t0;
    ok('документ отрендерен', !!(real && real.png && real.png.length > 5000),
      real ? `${real.png.length} байт за ${ms} мс` : 'null');
    if (real) {
      ok('это PNG', real.png.slice(1, 4).toString() === 'PNG');
      ok('источник помечен как libreoffice', real.source === 'libreoffice', String(real.source));

      // Ключевое отличие от старого поведения: настоящая вёрстка «весит»
      // заметно больше выжимки того же текста (таблица, линии, сетка).
      const textPng = await docText.renderTextPreviewPng(
        'СЧЕТ на оплату № 42 от 05.12.2026\nПоставщик: ООО ПРОВЕРКА ПРЕВЬЮ\nИтого: 3500');
      if (textPng) {
        ok('документ содержательнее текстовой выжимки',
          real.png.length > textPng.length * 1.5,
          `документ ${real.png.length}b vs текст ${textPng.length}b`);
      }
    }
  }

  /* ══════════ C. Нечитаемый файл не ломает превью ══════════ */
  console.log('\n=== C. Нечитаемый файл не ломает превью ===');
  const os = require('os');
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prevbad-'));
  const badPath = path.join(badDir, 'broken.xlsx');
  fs.writeFileSync(badPath, Buffer.from('это не Excel, а мусор'));
  let bad;
  let threw = false;
  try { bad = await docText.renderDocumentPreviewPng(badPath, 'broken.xlsx'); }
  catch (_) { threw = true; }
  /* Главное требование — НЕ падать. Что вернуть: LibreOffice на пустом/битом
   * файле нередко рисует пустую страницу и отдаёт валидный PNG (проверено на
   * проде: 7 459 байт). Это не ошибка — белый лист честно показывает, что в
   * файле нечего отображать, а роут всё равно решает по размеру картинки.
   * Поэтому принимаем и null, и маленький PNG, но НИКОГДА не исключение. */
  ok('битый файл не роняет рендер (нет исключения)', threw === false);
  ok('результат либо null, либо пустая страница',
    bad === null || (bad && bad.png && bad.png.length < 60000),
    bad ? `${bad.png.length} байт` : 'null');
  fs.rmSync(badDir, { recursive: true, force: true });
  if (xlsxPath) { try { fs.rmSync(path.dirname(xlsxPath), { recursive: true, force: true }); } catch (_) {} }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('FATAL', e && e.stack); process.exit(1); });
