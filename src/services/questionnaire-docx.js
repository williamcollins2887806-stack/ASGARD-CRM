'use strict';
/**
 * DOCX опросного листа — то, что уходит клиенту.
 *
 * ЗАЧЕМ ИМЕННО DOCX, А НЕ ССЫЛКА НА ФОРМУ. Клиенты — промышленники,
 * привыкшие к письмам и вложениям. Ссылку они часто не открывают, а файл
 * заполняют и возвращают ответом. Поэтому:
 *   - таблица «№ | Вопрос | Ответ»;
 *   - что уже заполнено — серым (клиент видит, что мы знаем);
 *   - что пусто — с местом под ввод и подсказкой «заполните»;
 *   - просьба вернуть файл ответом.
 *
 * Собираем БЕЗ шаблона .docx: docxtemplater требует заготовку с плейсхолдерами,
 * а нам нужна таблица переменной длины. Проще и надёжнее собрать документ
 * программно через docx-пакеты — не зависит от наличия tpl-файла на проде.
 */

const fs = require('fs');
const path = require('path');

/**
 * Минимальный DOCX своими руками (Office Open XML + ZIP).
 * Пакетов не добавляем: `docxtemplater` требует шаблон, а `docx` — новая
 * зависимость. ZIP собираем через adm-zip (уже есть), XML — строками.
 */

const ENT = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function esc(s) {
  return String(s == null ? '' : s);
}

/** Один абзац. */
function para(text, opts = {}) {
  const size = opts.size || 20;          // half-points: 20 = 10pt
  const bold = opts.bold ? '<w:b/>' : '';
  const color = opts.color ? `<w:color w:val="${opts.color}"/>` : '';
  const italic = opts.italic ? '<w:i/>' : '';
  const align = opts.align ? `<w:jc w:val="${opts.align}"/>` : '';
  return `<w:p><w:pPr><w:spacing w:after="${opts.after == null ? 60 : opts.after}"/>${align}` +
    `<w:rPr>${bold}${italic}${color}<w:sz w:val="${size}"/></w:rPr></w:pPr>` +
    `<w:r><w:rPr>${bold}${italic}${color}<w:sz w:val="${size}"/></w:rPr>` +
    `<w:t xml:space="preserve">${ENT(text)}</w:t></w:r></w:p>`;
}

/** Ячейка таблицы. */
function cell(text, opts = {}) {
  const w = opts.width ? `<w:tcW w:w="${opts.width}" w:type="dxa"/>` : '';
  const shade = opts.shade ? `<w:shd w:val="clear" w:fill="${opts.shade}"/>` : '';
  const bold = opts.bold ? '<w:b/>' : '';
  const color = opts.color ? `<w:color w:val="${opts.color}"/>` : '';
  const paras = String(text == null ? '' : text).split('\n').map((line) =>
    `<w:p><w:pPr><w:spacing w:after="20"/></w:pPr><w:r><w:rPr>${bold}${color}<w:sz w:val="18"/></w:rPr>` +
    `<w:t xml:space="preserve">${ENT(line)}</w:t></w:r></w:p>`
  ).join('');
  return `<w:tc><w:tcPr>${w}${shade}<w:vAlign w:val="top"/></w:tcPr>${paras || '<w:p/>'}</w:tc>`;
}

function tableRow(cells) {
  return `<w:tr>${cells.map((c) => (typeof c === 'string' ? cell(c) : cell(c.text, c))).join('')}</w:tr>`;
}

function buildDocumentXml(template, answers, meta) {
  const answersMap = answers || {};
  const title = template && template.title ? template.title : 'Опросный лист';
  const code = template && template.code ? template.code : '';

  let body = '';

  // Шапка
  body += para('АСГАРД-СЕРВИС', { bold: true, size: 26, color: '1E4D8C', after: 40 });
  body += para('Опросный лист по объекту', { size: 32, bold: true, after: 80 });
  body += para(`Услуга: ${code} · ${title}`, { size: 22, bold: true, after: 40 });
  if (meta && meta.company) body += para(`Заказчик: ${meta.company}`, { size: 20, after: 40 });
  if (meta && meta.object) body += para(`Объект: ${meta.object}`, { size: 20, after: 40 });
  if (meta && meta.date) body += para(`Дата: ${meta.date}`, { size: 20, after: 120 });

  body += para(
    'Заполните, пожалуйста, пустые поля и верните файл ответом на письмо. ' +
    'Уже заполненные серым проверить тоже стоит — данные взяты из нашего разговора.',
    { size: 18, italic: true, color: '666666', after: 160 }
  );

  // Таблица вопросов: № | Вопрос | Ответ
  let rows = '';
  rows += tableRow([
    { text: '№', bold: true, width: 500, shade: 'F0F2F5' },
    { text: 'Вопрос', bold: true, width: 4200, shade: 'F0F2F5' },
    { text: 'Ответ', bold: true, width: 4000, shade: 'F0F2F5' },
  ]);

  let n = 0;
  for (const block of (template && template.blocks) || []) {
    // Заголовок блока отдельной строкой на всю ширину
    if (!block.items || !block.items.length) continue;
    rows += `<w:tr>${cell(
      { text: block.title || '', bold: true, width: 8700, shade: 'E8EEF6' }
    ).repeat(1)}${cell('', { width: 0 })}${cell('', { width: 0 })}</w:tr>`;

    for (const it of block.items) {
      if (it.kind === 'note') continue;
      n += 1;
      const val = answersMap[it.qid];
      const filled = val != null && String(val).trim() !== '';
      const shown = Array.isArray(val)
        ? val.map((r) => Object.entries(r || {}).map(([k, v]) => `${k}: ${v}`).join(', ')).join('; ')
        : (filled ? String(val) : '');
      rows += tableRow([
        { text: String(n), width: 500 },
        { text: it.text, width: 4200 },
        {
          text: filled ? shown : '____________________',
          width: 4000,
          color: filled ? '888888' : '000000',
        },
      ]);
      // Подсказка по вариантам: клиент должен знать допустимые ответы
      if (it.kind === 'choice' && Array.isArray(it.options) && it.options.length) {
        rows += `<w:tr>${cell('', { width: 500 })}${cell(
          { text: 'Варианты: ' + it.options.join(' / '), width: 4200, color: '777777' }
        )}${cell('', { width: 4000 })}</w:tr>`;
      }
    }
  }

  body += `<w:tbl><w:tblPr><w:tblW w:w="8700" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="6" w:color="CCCCCC"/>` +
    `<w:left w:val="single" w:sz="6" w:color="CCCCCC"/>` +
    `<w:bottom w:val="single" w:sz="6" w:color="CCCCCC"/>` +
    `<w:right w:val="single" w:sz="6" w:color="CCCCCC"/>` +
    `<w:insideH w:val="single" w:sz="4" w:color="DDDDDD"/>` +
    `<w:insideV w:val="single" w:sz="4" w:color="DDDDDD"/>` +
    `</w:tblBorders></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="500"/><w:gridCol w:w="4200"/><w:gridCol w:w="4000"/></w:tblGrid>` +
    rows + '</w:tbl>';

  body += para('', { after: 120 });
  body += para('Заполнил: ______________________   Должность: ______________________', { size: 18, after: 80 });
  body += para('Дата: «____» ______________ 20___ г.        Подпись: ______________', { size: 18, after: 160 });
  body += para(
    'Если удобнее ответить письмом — перечислите ответы по номерам вопросов.',
    { size: 16, italic: true, color: '666666' }
  );

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
<w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1134"/></w:sectPr>
</w:body></w:document>`;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

/**
 * Собрать DOCX в Buffer.
 * @param {object} template — {code,title,blocks}
 * @param {object} answers — {qid: value}
 * @param {object} meta — {company,object,date}
 */
function buildDocx(template, answers, meta) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from(CONTENT_TYPES, 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(RELS, 'utf8'));
  zip.addFile('word/document.xml', Buffer.from(buildDocumentXml(template, answers, meta), 'utf8'));
  return zip.toBuffer();
}

/** Сохранить в uploads и вернуть путь. */
function saveDocx(template, answers, meta, fillId) {
  const dir = path.join(__dirname, '..', '..', 'uploads', 'questionnaires');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `questionnaire_${template.code}_${fillId || 'x'}_${stamp}.docx`;
  const full = path.join(dir, name);
  fs.writeFileSync(full, buildDocx(template, answers, meta));
  return { path: full, filename: name };
}

module.exports = { buildDocx, saveDocx, buildDocumentXml };
