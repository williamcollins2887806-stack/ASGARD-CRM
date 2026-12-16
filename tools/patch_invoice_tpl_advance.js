'use strict';
/**
 * Вставляет в invoice-tpl.docx блок зачёта аванса.
 * Условия docxtemplater обязаны жить внутри <w:t>, иначе теги остаются текстом.
 */
const PizZip = require('pizzip');
const fs = require('fs');
const path = require('path');

const tpl = path.join(__dirname, '..', 'templates', 'billing', 'invoice-tpl.docx');
const z = new PizZip(fs.readFileSync(tpl));
let xml = z.file('word/document.xml').asText();

function row(labelXml, valueXml, opts = {}) {
  const borderTop = opts.hi
    ? '<w:top w:val="single" w:color="B8C0CC" w:sz="6"/><w:left w:val="single" w:color="D04848" w:sz="18"/><w:bottom w:val="single" w:color="B8C0CC" w:sz="6"/><w:right w:val="none" w:color="FFFFFF" w:sz="0"/>'
    : '<w:top w:val="none" w:color="FFFFFF" w:sz="0"/><w:left w:val="none" w:color="FFFFFF" w:sz="0"/><w:bottom w:val="none" w:color="FFFFFF" w:sz="0"/><w:right w:val="none" w:color="FFFFFF" w:sz="0"/>';
  const borderVal = opts.hi
    ? '<w:top w:val="single" w:color="B8C0CC" w:sz="6"/><w:left w:val="none" w:color="FFFFFF" w:sz="0"/><w:bottom w:val="single" w:color="B8C0CC" w:sz="6"/><w:right w:val="single" w:color="B8C0CC" w:sz="6"/>'
    : '<w:top w:val="none" w:color="FFFFFF" w:sz="0"/><w:left w:val="none" w:color="FFFFFF" w:sz="0"/><w:bottom w:val="none" w:color="FFFFFF" w:sz="0"/><w:right w:val="none" w:color="FFFFFF" w:sz="0"/>';
  const shd = opts.hi ? '<w:shd w:fill="F7F9FC" w:val="clear"/>' : '';
  const color = opts.hi ? '005898' : '1A1A1A';
  const sz = opts.hi ? '22' : '18';
  const labelBold = !!opts.hi;
  const note = opts.note || '';
  const prefix = opts.prefix || '';
  const suffix = opts.suffix || '';
  return '<w:tr>'
    + '<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="7348"/><w:tcBorders>' + borderTop + '</w:tcBorders>' + shd
    + '<w:tcMar><w:top w:type="dxa" w:w="35"/><w:left w:type="dxa" w:w="40"/><w:bottom w:type="dxa" w:w="35"/><w:right w:type="dxa" w:w="100"/></w:tcMar><w:vAlign w:val="top"/></w:tcPr>'
    + '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="276"/><w:jc w:val="right"/></w:pPr>'
    + (prefix
      ? '<w:r><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/><w:color w:val="FFFFFF"/></w:rPr><w:t>' + prefix + '</w:t></w:r>'
      : '')
    + '<w:r><w:rPr><w:b' + (labelBold ? '' : ' w:val="false"') + '/><w:bCs' + (labelBold ? '' : ' w:val="false"')
    + '/><w:i w:val="false"/><w:iCs w:val="false"/><w:color w:val="' + color + '"/><w:sz w:val="' + sz
    + '"/><w:szCs w:val="' + sz + '"/><w:rFonts w:ascii="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr>'
    + '<w:t xml:space="preserve">' + labelXml + '</w:t></w:r>' + note
    + (suffix
      ? '<w:r><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/><w:color w:val="FFFFFF"/></w:rPr><w:t>' + suffix + '</w:t></w:r>'
      : '')
    + '</w:p></w:tc>'
    + '<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="2858"/><w:tcBorders>' + borderVal + '</w:tcBorders>' + shd
    + '<w:tcMar><w:top w:type="dxa" w:w="35"/><w:left w:type="dxa" w:w="40"/><w:bottom w:type="dxa" w:w="35"/><w:right w:type="dxa" w:w="40"/></w:tcMar><w:vAlign w:val="top"/></w:tcPr>'
    + '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="276"/><w:jc w:val="right"/></w:pPr>'
    + '<w:r><w:rPr><w:b/><w:bCs/><w:i w:val="false"/><w:iCs w:val="false"/><w:color w:val="' + color
    + '"/><w:sz w:val="' + sz + '"/><w:szCs w:val="' + sz
    + '"/><w:rFonts w:ascii="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr>'
    + '<w:t xml:space="preserve">' + valueXml + '</w:t></w:r></w:p></w:tc></w:tr>';
}

const noteRun = '<w:r><w:rPr><w:b w:val="false"/><w:bCs w:val="false"/><w:i/><w:iCs/><w:color w:val="5A6472"/><w:sz w:val="14"/><w:szCs w:val="14"/><w:rFonts w:ascii="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman"/></w:rPr><w:t xml:space="preserve"> {advance_note}</w:t></w:r>';

// Снять прошлую попытку патча (сырые {#has_advance} вне w:t)
if (xml.includes('{#has_advance}') || xml.includes('{^has_advance}')) {
  const mi = xml.indexOf('{#has_advance}');
  const alt = xml.indexOf('{^has_advance}');
  const startMarker = mi >= 0 ? mi : alt;
  // ищем начало блока: либо сырой тег, либо строка «Итого работ»
  let start = xml.lastIndexOf('<w:tr>', startMarker);
  if (start < 0) start = startMarker;
  // конец — после последней строки «К оплате по счёту» / {/has_advance}
  let end = xml.lastIndexOf('{/has_advance}');
  if (end < 0) end = xml.indexOf('{total}', start);
  end = xml.indexOf('</w:tr>', end) + 7;
  // может быть два закрывающих — берём самый правый в пределах следующего куска
  const chunkEnd = xml.indexOf('Всего наименований', start);
  const lastClose = xml.lastIndexOf('{/has_advance}', chunkEnd > 0 ? chunkEnd : undefined);
  if (lastClose > start) end = xml.indexOf('</w:tr>', lastClose) + 7;
  xml = xml.slice(0, start) + '___TOTALS_PLACEHOLDER___' + xml.slice(end);
}

if (!xml.includes('___TOTALS_PLACEHOLDER___')) {
  const marker = 'Итого без НДС';
  const mi = xml.indexOf(marker);
  if (mi < 0) throw new Error('marker not found');
  const start = xml.lastIndexOf('<w:tr>', mi);
  const ei = xml.indexOf('{total}', mi);
  const end = xml.indexOf('</w:tr>', ei) + 7;
  const old = xml.slice(start, end);
  if (!old.includes('{amount}') || !old.includes('{total}')) {
    throw new Error('unexpected totals block');
  }
  xml = xml.slice(0, start) + '___TOTALS_PLACEHOLDER___' + xml.slice(end);
}

const replacement =
  row('Итого работ без НДС:', '{works_amount} ₽', { prefix: '{#has_advance}' })
  + row('Зачёт аванса:', '−{advance_ex_vat} ₽', { note: noteRun })
  + row('К расчёту без НДС:', '{payable_amount} ₽')
  + row('НДС {vat_pct}%:', '{vat_amount} ₽')
  + row('К оплате по счёту:', '{total} ₽', { hi: true, suffix: '{/has_advance}' })
  + row('Итого без НДС:', '{amount} ₽', { prefix: '{^has_advance}' })
  + row('НДС {vat_pct}%:', '{vat_amount} ₽')
  + row('К оплате по счёту:', '{total} ₽', { hi: true, suffix: '{/has_advance}' });

xml = xml.replace('___TOTALS_PLACEHOLDER___', replacement);
z.file('word/document.xml', xml);
fs.writeFileSync(tpl, z.generate({ type: 'nodebuffer' }));
console.log('OK re-patched invoice-tpl.docx with in-w:t conditionals');
