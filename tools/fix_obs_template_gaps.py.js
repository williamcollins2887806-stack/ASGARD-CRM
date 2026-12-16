'use strict';
/**
 * V492: правки шаблона письма ОБС по замечаниям Д. Путкова (12.11.2026).
 *
 *  1. Разрыв между строкой «Исх. № …» и «Уважаемые Коллеги!».
 *  2. Разрыв между «Уважаемые Коллеги!» и первым абзацем текста.
 *  3. «Генеральный директор» и ФИО — в ОДНОЙ плоскости (одна строка блока
 *     подписи). В шаблоне после должности стоял `<w:br/>`, из-за чего должность
 *     переносилась на вторую строку, а ФИО оставалось на первой.
 *
 * Скрипт идемпотентен: повторный запуск ничего не меняет.
 * Запуск: node tools/fix_obs_template_gaps.py.js
 */
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');

const TPL = path.join(__dirname, '..', 'templates', 'obs-letter-tpl.docx');

/** Проставить отбивку абзацу, содержащему маркер. */
function setSpacing(xml, marker, { before = 0, after = 0 }) {
  const pRe = /<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g;
  let changed = 0;
  const out = xml.replace(pRe, (p) => {
    if (!p.includes(marker)) return p;
    let next = p;
    const spacingAttrs = `w:before="${before}" w:after="${after}"`;
    if (/<w:spacing\b[^>]*\/>/.test(next)) {
      next = next.replace(/<w:spacing\b([^>]*)\/>/, (m, attrs) => {
        let a = attrs
          .replace(/\sw:before="[^"]*"/g, '')
          .replace(/\sw:after="[^"]*"/g, '');
        return `<w:spacing${a} ${spacingAttrs}/>`;
      });
    } else if (/<w:pPr>/.test(next)) {
      next = next.replace(/<w:pPr>/, `<w:pPr><w:spacing ${spacingAttrs}/>`);
    } else {
      next = next.replace(/^(<w:p\b[^>]*>)/, `$1<w:pPr><w:spacing ${spacingAttrs}/></w:pPr>`);
    }
    if (next !== p) changed += 1;
    return next;
  });
  return { xml: out, changed };
}

/** Убрать перенос строки в ячейке должности: «Генеральный директор» + ФИО в одну линию. */
function flattenPositionCell(xml) {
  const re = /(<w:p\b[^>]*>)(?:(?!<\/w:p>)[\s\S])*?\{gendir_position\}(?:(?!<\/w:p>)[\s\S])*?(<\/w:p>)/;
  const m = xml.match(re);
  if (!m) return { xml, changed: 0 };
  const para = m[0];
  if (!/<w:br\s*\/>/.test(para)) return { xml, changed: 0 };
  // Убираем переносы и пустые прогоны после должности.
  let next = para.replace(/<w:br\s*\/>/g, '');
  next = next.replace(/<w:r\b(?:(?!<\/w:r>)[\s\S])*?<w:t(?:\s[^>]*)?><\/w:t>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g, '');
  next = next.replace(/<w:r\b(?:(?!<\/w:r>)[\s\S])*?<w:t(?:\s[^>]*)?>\s*<\/w:t>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g, '');
  return { xml: xml.replace(para, () => next), changed: 1 };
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
  let spacingFixed = 0;

  // 1. После «Исх. № …» — 240 twips (12 pt) воздуха, как между реквизитами.
  let r = setSpacing(xml, '{letter_number}', { before: 0, after: 240 });
  xml = r.xml; spacingFixed += r.changed;

  // 2. Вокруг приветствия: сверху 240, снизу 240.
  r = setSpacing(xml, '{recipient_greeting}', { before: 240, after: 240 });
  xml = r.xml; spacingFixed += r.changed;

  // 3. Должность директора — без переноса, в одной плоскости с ФИО.
  const flat = flattenPositionCell(xml);
  xml = flat.xml;

  if (xml === before) {
    console.log('шаблон уже корректен — изменений нет');
    return;
  }
  zip.file('word/document.xml', xml);
  const out = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  fs.writeFileSync(TPL, out);

  console.log('исправлено:');
  console.log('  • отбивки абзацев :', spacingFixed);
  console.log('  • перенос в блоке подписи убран :', flat.changed);
  console.log('размер:', buf.length, '→', out.length);
}

main();
