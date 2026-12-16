'use strict';
/** Проверка генератора DOCX: собирается, читается, содержит вопросы. */
const fs = require('fs');
const path = require('path');
const os = require('os');
const AdmZip = require('adm-zip');
const d = require('../src/services/questionnaire-docx');
const sheets = require('../config/questionnaires/sheets.json');

const tpl = sheets.sheets.find((s) => s.code === '04');
const answers = {
  [tpl.blocks[0].items[0].qid]: 'ООО «Теплосеть», Киров',
  [tpl.blocks[0].items[2].qid]: 'Энергетика, ТЭЦ, ГРЭС',
};

const buf = d.buildDocx(tpl, answers, {
  company: 'ООО «Теплосеть»',
  object: 'Котельная № 3',
  date: '22.11.2026',
});

const out = path.join(os.tmpdir(), 'qm_test.docx');
fs.writeFileSync(out, buf);
console.log('DOCX байт:', buf.length, '->', out);

const zip = new AdmZip(out);
const names = zip.getEntries().map((e) => e.entryName);
console.log('частей:', names.length, '|', names.join(', '));

const xml = zip.readAsText('word/document.xml');
console.log('document.xml:', xml.length, 'символов');
console.log('таблица:', xml.includes('<w:tbl>'));
console.log('название услуги:', xml.includes('Котлы всех типов'));
console.log('ответ клиента:', xml.includes('Теплосеть'));
console.log('пустое поле с чертой:', xml.includes('____'));
console.log('варианты выбора:', xml.includes('Варианты:'));
console.log('просьба вернуть:', xml.includes('верните файл'));
console.log('FFFD:', (xml.match(/\uFFFD/g) || []).length);

const fails = [];
if (!xml.includes('<w:tbl>')) fails.push('нет таблицы');
if (!xml.includes('Теплосеть')) fails.push('нет ответа');
if (!xml.includes('____')) fails.push('нет места под ввод');
if ((xml.match(/\uFFFD/g) || []).length) fails.push('битая кодировка');
console.log('');
console.log(fails.length ? 'FAIL: ' + fails.join(', ') : 'PASS: документ собран корректно');
process.exit(fails.length ? 1 : 0);
