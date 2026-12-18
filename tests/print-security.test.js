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
  ok('отказ /uploads/private%5Cx (encoded backslash)', throwsCode(() => sanitizeSourceUrl('/uploads/private%5Cx.pdf'), 403));
  ok('отказ /uploads/doc-hub/%2fobs-letters', throwsCode(() => sanitizeSourceUrl('/uploads/doc-hub/%2fobs-letters/x.pdf'), 403));
  ok('пустой url — 400', throwsCode(() => sanitizeSourceUrl(''), 400));

  console.log('\n2) print-service — нормализация в PDF');
  const txt = await printSvc.normalizeToPdf(Buffer.from('Тестовый документ для печати\nстрока 2', 'utf8'), 'test.txt', 'text/plain');
  ok('txt → PDF (%PDF-)', Buffer.isBuffer(txt.buffer) && txt.buffer.slice(0, 5).toString('latin1') === '%PDF-');
  ok('txt → kind=text', txt.kind === 'text');
  const pdf = await printSvc.normalizeToPdf(Buffer.from('%PDF-1.4\n%test\n'), 'test.pdf', 'application/pdf');
  ok('pdf как есть', pdf.kind === 'pdf' && Buffer.isBuffer(pdf.buffer));
  // Дефект верификатора: DOCX с именем *.pdf должен идти в Office-конвертацию, а не «как PDF».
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

  console.log(`\nИТОГ: ${checks} ok, ${fails} fail`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FAIL: тест упал:', e); process.exit(1); });
