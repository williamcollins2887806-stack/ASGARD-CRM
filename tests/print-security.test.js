'use strict';

/**
 * Юнит-тест контура печати (без БД и CUPS).
 *
 * Что проверяем (класс дефектов «SSRF / обход прав / чужой файл»):
 *  1. sanitizeSourceUrl пропускает только относительные /api/... и /uploads/...;
 *  2. внешние URL (http://, //host, file:, data:) и path traversal — отказ 400/403;
 *  3. /uploads/private/** и /uploads/doc-hub/obs-letters/** — отказ 403 (ACL-роуты);
 *  4. token= вырезается из query (авторизация пойдёт заголовком);
 *  5. normalizeToPdf: .txt → PDF (сигнатура %PDF-), пустой буфер → 400, неподдерживаемый формат → 415;
 *  6. safeQueue / safeTitle чистят управляющие символы и не дают подсунуть опции `lp`.
 *
 * Запуск: node tests/print-security.test.js
 */
const assert = require('assert');
const path = require('path');

const printSvc = require('../src/services/print-service');

// sanitizeSourceUrl — чистая функция, экспортируется из роута специально для теста.
const { sanitizeSourceUrl } = require('../src/routes/print');

let checks = 0; let fails = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function throwsCode(fn, code) {
  try { fn(); return false; } catch (e) { return e && e.statusCode === code; }
}

(async () => {
  console.log('\n1) sanitizeSourceUrl — пропуск своих и запрет SSRF');
  const pass = (u, expect) => {
    const got = sanitizeSourceUrl(u);
    ok(`pass ${u}`, got === expect, `got ${got}`);
  };
  pass('/api/files/download/abc.pdf', '/api/files/download/abc.pdf');
  pass('/api/files/download/abc.pdf?token=SEKRET', '/api/files/download/abc.pdf');
  pass('/api/shared-drive/download?path=%D0%A1%D1%87%D1%91%D1%82.pdf&token=T', '/api/shared-drive/download?path=%D0%A1%D1%87%D1%91%D1%82.pdf');
  pass('/uploads/tkp/file.pdf', '/uploads/tkp/file.pdf');
  ok('отказ http://evil', throwsCode(() => sanitizeSourceUrl('http://evil.com/api/files/download/x'), 400));
  ok('отказ //evil', throwsCode(() => sanitizeSourceUrl('//evil.com/api/files/download/x'), 400));
  ok('отказ file://', throwsCode(() => sanitizeSourceUrl('file:///etc/passwd'), 400));
  ok('отказ data:', throwsCode(() => sanitizeSourceUrl('data:text/html,<script>'), 400));
  ok('отказ не-API пути', throwsCode(() => sanitizeSourceUrl('/etc/passwd'), 400));
  ok('отказ .. traversal', throwsCode(() => sanitizeSourceUrl('/api/files/download/../../.env'), 400));
  ok('отказ encoded ..', throwsCode(() => sanitizeSourceUrl('/api/files/download/%2e%2e/%2e%2e/.env'), 400));
  ok('отказ /uploads/private', throwsCode(() => sanitizeSourceUrl('/uploads/private/x.pdf'), 403));
  ok('отказ /uploads/doc-hub/obs-letters', throwsCode(() => sanitizeSourceUrl('/uploads/doc-hub/obs-letters/x.pdf'), 403));
  ok('отказ /uploads//private (двойной слэш)', throwsCode(() => sanitizeSourceUrl('/uploads//private/x.pdf'), 403));
  ok('отказ /uploads/doc-hub//obs-letters (двойной слэш)', throwsCode(() => sanitizeSourceUrl('/uploads/doc-hub//obs-letters/x.pdf'), 403));
  ok('отказ /uploads/private%5Cx (encoded backslash)', (() => {
    try { sanitizeSourceUrl('/uploads/private%5Cx.pdf'); return false; }
    catch (e) { return e.statusCode === 400 || e.statusCode === 403; }
  })());
  ok('отказ /uploads/doc-hub/%2fobs-letters', throwsCode(() => sanitizeSourceUrl('/uploads/doc-hub/%2fobs-letters/x.pdf'), 403));
  ok('отказ /uploads/./private (dot-сегмент)', throwsCode(() => sanitizeSourceUrl('/uploads/./private/x.pdf'), 400));
  ok('отказ /uploads/%2e/private', throwsCode(() => sanitizeSourceUrl('/uploads/%2e/private/x.pdf'), 400));
  ok('отказ multi-encode %252e%252e%252f', throwsCode(() => sanitizeSourceUrl('/uploads/x/%252e%252e%252fprivate%252fa.pdf'), 400));
  ok('кириллица/пробел в имени сохраняются закодированными',
    sanitizeSourceUrl('/uploads/office-import/contracts/1_%D0%90%D1%81%D0%B3%D0%B0%D1%80%D0%B4%20%D0%A1%D0%B5%D1%80%D0%B2%D0%B8%D1%81.pdf')
      === '/uploads/office-import/contracts/1_%D0%90%D1%81%D0%B3%D0%B0%D1%80%D0%B4%20%D0%A1%D0%B5%D1%80%D0%B2%D0%B8%D1%81.pdf');
  ok('процент в имени кодируется (%25)', sanitizeSourceUrl('/api/files/download/100%25.pdf') === '/api/files/download/100%25.pdf');
  ok('пустой url — 400', throwsCode(() => sanitizeSourceUrl(''), 400));

  console.log('\n2) print-service — нормализация в PDF');
  const txt = await printSvc.normalizeToPdf(Buffer.from('Тестовый документ для печати\nстрока 2', 'utf8'), 'test.txt', 'text/plain');
  ok('txt → PDF (%PDF-)', Buffer.isBuffer(txt.buffer) && txt.buffer.slice(0, 5).toString('latin1') === '%PDF-');
  ok('txt → kind=text', txt.kind === 'text');
  const pdf = await printSvc.normalizeToPdf(Buffer.from('%PDF-1.4\n%test\n'), 'test.pdf', 'application/pdf');
  ok('pdf как есть', pdf.kind === 'pdf' && Buffer.isBuffer(pdf.buffer));
  // DOCX с именем *.pdf должен идти в Office-конвертацию, а не «как PDF».
  let docxMasked = null;
  try {
    docxMasked = await printSvc.normalizeToPdf(
      Buffer.from('PK\x03\x04fake-docx-not-pdf'),
      'Договор_1.pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
  } catch (e) { docxMasked = { error: e.statusCode, message: e.message }; }
  ok('DOCX с именем .pdf НЕ проходит как PDF',
    !docxMasked || docxMasked.kind !== 'pdf' || (docxMasked.buffer && docxMasked.buffer.slice(0, 5).toString('latin1') === '%PDF-'),
    JSON.stringify(docxMasked ? { kind: docxMasked.kind, error: docxMasked.error, sig: docxMasked.buffer && docxMasked.buffer.slice(0, 2).toString('latin1') } : null));
  // Текст, начинающийся с «PK», не должен уходить в Office (дефект 18.12.2026).
  const pkText = await printSvc.normalizeToPdf(Buffer.from('PK report text 2026\nстрока'), 'report.txt', 'text/plain');
  ok('текст с «PK» в начале → text, не office', pkText.kind === 'text' && pkText.buffer.slice(0, 5).toString('latin1') === '%PDF-');
  // Обычный zip-архив не должен отправляться в LibreOffice.
  let zipErr = null;
  try { await printSvc.normalizeToPdf(Buffer.from('PK\x03\x04not-an-office-zip'), 'archive.zip', 'application/zip'); }
  catch (e) { zipErr = e.statusCode; }
  ok('обычный zip → 415, не office', zipErr === 415, `code=${zipErr}`);
  ok('пустой буфер → 400', await (async () => {
    try { await printSvc.normalizeToPdf(Buffer.alloc(0), 'x.pdf', 'application/pdf'); return false; }
    catch (e) { return e.statusCode === 400; }
  })());
  ok('неизвестный формат → 415', await (async () => {
    try { await printSvc.normalizeToPdf(Buffer.from('MZ...'), 'virus.exe', 'application/octet-stream'); return false; }
    catch (e) { return e.statusCode === 415; }
  })());

  console.log('\n2b) print-service — разбор lpstat и статусы');
  ok('lpstat: активные и completed не смешиваются',
    JSON.stringify(printSvc.parseLpstatIds('CanonMF750C-2   root 12288 Fri\nCanonMF750C-1  root  1024 Fri')) === JSON.stringify(['CanonMF750C-2', 'CanonMF750C-1']));
  ok('lpstat: пустой вывод → []', printSvc.parseLpstatIds('').length === 0);

  console.log('\n3) safeQueue / safeTitle');
  ok('safeQueue пропускает CanonMF750C', printSvc.safeQueue('CanonMF750C') === 'CanonMF750C');
  ok('safeQueue отвергает пробел/инъекцию', printSvc.safeQueue('Canon MF750C -o foo') === null);
  ok('safeQueue отвергает пустое', printSvc.safeQueue('') === null);
  ok('safeTitle чистит управляющие символы', printSvc.safeTitle('  счёт\n\x00№1  ') === 'счёт №1');

  console.log('\n4) изображения JPEG / HEIC');
  ok('JPEG magic', printSvc.isImageMagic(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0])));
  const heic = Buffer.alloc(24);
  heic.writeUInt32BE(24, 0);
  heic.write('ftyp', 4);
  heic.write('heic', 8);
  heic.write('mif1', 16);
  ok('HEIC magic (ftypheic)', printSvc.isImageMagic(heic));
  const heif = Buffer.alloc(24);
  heif.writeUInt32BE(24, 0);
  heif.write('ftyp', 4);
  heif.write('mif1', 8);
  ok('HEIF magic (ftypmif1)', printSvc.isImageMagic(heif));
  ok('случайные байты — не картинка', !printSvc.isImageMagic(Buffer.from('MZ executable')));

  console.log('\n5) список принтеров без CUPS');
  const fromSettings = printSvc.printersFromSettings({
    defaultPrinter: 'CanonMF750C',
    printers: { CanonMF750C: { title: 'Canon MF750C', uri: 'ipp://192.168.22.72:631/ipp/print' } },
  });
  ok('settings → CanonMF750C', fromSettings.length === 1 && fromSettings[0].name === 'CanonMF750C');
  ok('title Canon MF750C', fromSettings[0] && fromSettings[0].title === 'Canon MF750C');
  const listed = await printSvc.listPrinters(null);
  ok('listPrinters без CUPS не пустой', Array.isArray(listed) && listed.length >= 1);
  ok('в списке человеческое имя или очередь', listed.some((p) => p.name === 'CanonMF750C' || p.title === 'Canon MF750C'));

  console.log(`\nИТОГ: ${checks} ok, ${fails} fail`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FAIL: тест упал:', e); process.exit(1); });
