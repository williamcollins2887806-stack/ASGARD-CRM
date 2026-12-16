'use strict';
/**
 * Проверка, что новый DOCX — валидный OOXML: распаковываем ZIP и
 * проверяем обязательные части. «Word сломанный» = файл не открывается,
 * значит важно проверить структуру, а не только подпись PK.
 */
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

const f = process.argv[2];
if (!f) { console.log('укажи файл'); process.exit(1); }

(async () => {
  const buf = fs.readFileSync(f);
  console.log('файл:   ' + path.basename(f));
  console.log('размер: ' + buf.length + ' Б');
  console.log('подпись: ' + buf.slice(0, 4).toString('hex'));

  if (!/^504b/.test(buf.slice(0, 4).toString('hex'))) {
    console.log('\nЭТО НЕ DOCX: файл не ZIP. Первые байты как текст:');
    console.log('  ' + buf.slice(0, 60).toString('utf8').replace(/\n/g, ' '));
    process.exit(1);
  }

  const zip = await JSZip.loadAsync(buf);
  const need = [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/document.xml'
  ];
  let ok = true;
  console.log('\nструктура OOXML:');
  for (const n of need) {
    const has = !!zip.file(n);
    console.log('  ' + (has ? 'ЕСТЬ ' : 'НЕТ  ') + n);
    if (!has) ok = false;
  }

  if (zip.file('word/document.xml')) {
    const xml = await zip.file('word/document.xml').async('string');
    console.log('  document.xml: ' + xml.length + ' симв.');
    const text = (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [])
      .map((m) => m.replace(/<[^>]+>/g, '')).join(' ');
    console.log('  текст внутри: «' + text.slice(0, 100) + '»');
    if (!text.trim()) { console.log('  ВНИМАНИЕ: текста нет'); ok = false; }
  }

  console.log('\nИТОГ: ' + (ok ? 'PASS — валидный DOCX, Word откроет' : 'FAIL — файл битый'));
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ошибка разбора: ' + e.message);
  process.exit(1);
});
