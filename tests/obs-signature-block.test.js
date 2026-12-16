'use strict';

/**
 * tests/obs-signature-block.test.js
 *
 * V494: блок подписи письма ОБС — по эталону заказчика (16.11.2026).
 *
 * Эталон на скриншоте:
 *   Генеральный директор      ______________________      Кудряшов О.С.
 *   ООО «Асгард-Сервис»            (подпись)          (расшифровка подписи)
 *                                МП
 *
 * Плюс два требования к тексту: отбивка после «Уважаемые Коллеги!» заметно
 * больше прежней, и основной текст выровнен по ширине.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const PizZip = require('pizzip');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function templateXml() {
  const zip = new PizZip(fs.readFileSync(path.join(ROOT, 'templates/obs-letter-tpl.docx')));
  return zip.file('word/document.xml').asText();
}

test('V494/1: в шаблоне есть «(подпись)» и «(расшифровка подписи)»', () => {
  const xml = templateXml();
  assert.ok(xml.includes('(подпись)'), 'подпись под линией');
  assert.ok(xml.includes('(расшифровка подписи)'), 'расшифровка под ФИО');
  assert.ok(/МП<\/w:t>/.test(xml), 'отметка МП');
});

test('V494/2: линия подписи — граница абзаца, а не пустое место', () => {
  const xml = templateXml();
  assert.ok(/<w:pBdr>[\s\S]{0,200}<w:bottom w:val="single"/.test(xml),
    'у абзаца подписи есть нижняя граница');
  // Якорь печати остался в блоке подписи (post-обработка ищет именно его).
  assert.ok(xml.includes('{%stamp_img}'), 'якорь печати на месте');
});

test('V494/3: должность и организация — строкой выше, без переноса', () => {
  const xml = templateXml();
  const i = xml.indexOf('{gendir_position}');
  assert.ok(i > 0, 'должность в шаблоне');
  const seg = xml.slice(i, i + 2000);
  assert.ok(seg.includes('{company_org_short}'), 'организация под должностью');
  assert.ok(!/<w:br\s*\/>/.test(seg.slice(0, 600)), 'переноса внутри абзаца нет');
});

test('V494/4: отбивка после приветствия больше, чем была', () => {
  const xml = templateXml();
  const i = xml.indexOf('{recipient_greeting}');
  assert.ok(i > 0, 'приветствие в шаблоне');
  const para = xml.slice(xml.lastIndexOf('<w:p ', i), xml.indexOf('</w:p>', i));
  const after = Number((para.match(/w:after="(\d+)"/) || [])[1] || 0);
  const before = Number((para.match(/w:before="(\d+)"/) || [])[1] || 0);
  assert.ok(after >= 480, `отбивка после приветствия ${after} twips (>=480)`);
  assert.ok(before >= 360, `отбивка перед приветствием ${before} twips (>=360)`);
});

test('V494/5: основной текст выровнен по ширине', () => {
  const svc = read('src/services/obs-letter.js');
  assert.ok(/\.body p\s*\{[\s\S]{0,600}text-align:\s*justify/.test(svc),
    'HTML-письмо по ширине');
  // Шаблон Word тоже печатает both — пост-обработка не должна это ломать.
  const xml = templateXml();
  assert.ok(/w:jc w:val="both"/.test(xml), 'в шаблоне Word — по ширине');
  assert.ok(!/w:jc w:val="left"/.test(read('src/services/obs-letter-docx.js')),
    'docx-сервис не перебивает выравнивание на left');
});

test('V494/6: ручной перенос не растягивает короткую строку', () => {
  // Причина прежнего дефекта — одиночный Enter внутри абзаца. Держим, чтобы
  // justify не вернул «нет переносов».
  const js = read('public/assets/js/obs-letter-modal.js');
  assert.ok(/raw\.split\(\/\\n\+\//.test(js), 'каждый Enter — новый абзац');
  assert.ok(!/split\(\/\\n\{2,\}\//.test(js), 'нет деления только по пустой строке');
});
