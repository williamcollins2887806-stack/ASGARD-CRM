'use strict';
/**
 * V494: блок подписи письма ОБС — как в эталоне заказчика (16.11.2026).
 *
 * ЭТАЛОН (скриншот Д. Путкова):
 *
 *   Генеральный директор        ______________________        Кудряшов О.С.
 *   ООО «Асгард-Сервис»              (подпись)              (расшифровка подписи)
 *                                  МП
 *
 * ЧТО БЫЛО. В шаблоне три колонки, но:
 *   • под линией не было подписи «(подпись)», а под ФИО — «(расшифровка подписи)»;
 *   • не было «МП»;
 *   • линия отсутствовала вовсе — только место, куда встаёт печать.
 *
 * Скрипт идемпотентен: повторный запуск ничего не меняет и печатает
 * «шаблон уже корректен».
 *
 * Запуск: node tools/fix_obs_signature_block.js
 */
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');

const TPL = path.join(__dirname, '..', 'templates', 'obs-letter-tpl.docx');

const FONT = 'Franklin Gothic Book';
const RPR = `<w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/><w:b/><w:bCs/></w:rPr>`;
const RPR_I = `<w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/><w:i/><w:iCs/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>`;

const run = (text, rpr) => `<w:r>${rpr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (inner, ppr) => `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${inner}</w:p>`;

/** Новая таблица подписи. */
function buildSignatureTable() {
  const tcPr = (w, extra) => `<w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>`
    + '<w:tcMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/>'
    + '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tcMar>'
    + `<w:vAlign w:val="center"/>${extra || ''}</w:tcPr>`;

  // Левая колонка: должность + организация, ниже — якорь печати.
  const left = `<w:tc>${tcPr(3969)}`
    + para(run('{gendir_position}', RPR), `<w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/><w:b/><w:bCs/></w:rPr>`)
    + para(run('{company_org_short}', RPR), `<w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/><w:b/><w:bCs/></w:rPr>`)
    + para(run('{stamp_img_tag}', RPR), '<w:jc w:val="right"/>')
    + '</w:tc>';

  // Средняя колонка: ЛИНИЯ для подписи (пустая, с нижней границей) и подпись
  // «(подпись)». Пустой абзац — ещё и якорь печати: пост-обработка ставит
  // оттиск именно сюда, поверх линии.
  const linePpr = '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="000000"/></w:pBdr>'
    + '<w:spacing w:before="240" w:after="0"/><w:jc w:val="center"/>';
  const mid = `<w:tc>${tcPr(2331)}`
    + para('', linePpr)
    + para(run('(подпись)', RPR_I), '<w:jc w:val="center"/><w:spacing w:before="40"/>')
    + '</w:tc>';

  // Правая колонка: ФИО и расшифровка.
  const right = `<w:tc>${tcPr(3796)}`
    + para(run('{gendir_name}', RPR), `<w:jc w:val="right"/><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/><w:b/><w:bCs/></w:rPr>`)
    + para(run('(расшифровка подписи)', RPR_I), '<w:jc w:val="right"/><w:spacing w:before="40"/>')
    + '</w:tc>';

  return '<w:tbl><w:tblPr><w:tblW w:w="4911" w:type="pct"/><w:tblInd w:w="108" w:type="dxa"/>'
    + '<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="10" w:type="dxa"/>'
    + '<w:right w:w="10" w:type="dxa"/></w:tblCellMar>'
    + '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="3969"/><w:gridCol w:w="2331"/><w:gridCol w:w="3796"/></w:tblGrid>'
    + `<w:tr><w:trPr><w:trHeight w:val="1463"/></w:trPr>${left}${mid}${right}</w:tr></w:tbl>`;
}

function main() {
  if (!fs.existsSync(TPL)) {
    console.error('НЕТ ШАБЛОНА:', TPL);
    process.exit(1);
  }
  const buf = fs.readFileSync(TPL);
  const zip = new PizZip(buf);
  const f = zip.file('word/document.xml');
  if (!f) { console.error('нет word/document.xml'); process.exit(1); }
  let xml = f.asText();
  const before = xml;

  // ── 1. Блок подписи ─────────────────────────────────────────────────────
  const at = xml.indexOf('{gendir_position}');
  if (at < 0) { console.error('не найден {gendir_position}'); process.exit(1); }
  const tblStart = xml.lastIndexOf('<w:tbl>', at);
  const tblEnd = xml.indexOf('</w:tbl>', at) + '</w:tbl>'.length;
  const oldTbl = xml.slice(tblStart, tblEnd);
  const alreadyNew = oldTbl.includes('(расшифровка подписи)');

  if (!alreadyNew) {
    // Тег печати переносим без изменений: ImageModule узнаёт картинку по имени
    // `stamp_img`, поэтому маркер специально такой.
    let newTbl = buildSignatureTable().replace('{stamp_img_tag}', '{%stamp_img}');
    xml = xml.slice(0, tblStart) + newTbl + xml.slice(tblEnd);
    console.log('  • таблица подписи перестроена по эталону');
  } else {
    console.log('  • таблица подписи уже по эталону');
  }

  // ── 2. «МП» под линией подписи ──────────────────────────────────────────
  if (!/МП<\/w:t>/.test(xml)) {
    const mp = '<w:p><w:pPr><w:spacing w:before="120" w:after="0"/><w:jc w:val="center"/></w:pPr>'
      + run('МП', RPR) + '</w:p>';
    const tEnd = xml.indexOf('</w:tbl>', xml.indexOf('{gendir_position}')) + '</w:tbl>'.length;
    xml = xml.slice(0, tEnd) + mp + xml.slice(tEnd);
    console.log('  • добавлено «МП»');
  }

  // ── 3. Отбивка вокруг приветствия ───────────────────────────────────────
  // Заказчик 16.11.2026: «сделать больше отступ по высоте после
  // "Уважаемые Коллеги!" — примерно такой же, как и перед текстом».
  // Ставим до 360 (18 pt), после 480 (24 pt): приветствие отделяется от
  // первого абзаца заметнее, чем раньше (было 240/240).
  {
    const pRe = /<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g;
    let fixed = 0;
    xml = xml.replace(pRe, (p) => {
      if (!p.includes('{recipient_greeting}')) return p;
      let next = p;
      const attrs = 'w:before="360" w:after="480"';
      if (/<w:spacing\b[^>]*\/>/.test(next)) {
        next = next.replace(/<w:spacing\b([^>]*)\/>/, (m, a) => {
          const cleaned = String(a).replace(/\sw:before="[^"]*"/g, '').replace(/\sw:after="[^"]*"/g, '');
          return `<w:spacing${cleaned} ${attrs}/>`;
        });
      } else if (/<w:pPr>/.test(next)) {
        next = next.replace(/<w:pPr>/, `<w:pPr><w:spacing ${attrs}/>`);
      }
      if (next !== p) fixed += 1;
      return next;
    });
    if (fixed) console.log('  • отбивка приветствия: 360/480 twips');
  }

  if (xml === before) {
    console.log('шаблон уже корректен — изменений нет');
    return;
  }
  zip.file('word/document.xml', xml);
  const out = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  fs.writeFileSync(TPL, out);
  console.log('размер:', buf.length, '→', out.length);
}

main();
