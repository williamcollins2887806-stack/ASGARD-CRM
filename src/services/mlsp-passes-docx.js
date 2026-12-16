'use strict';

/**
 * Выгрузка списка заявок МЛСП в Word.
 *
 * Собираем DOCX тем же путём, что report-any.js: минимальный каркас
 * ([Content_Types].xml + _rels/.rels + word/document.xml) в PizZip, затем
 * прогоняем через docxtemplater без тегов — он проверяет валидность пакета,
 * и ошибка XML вылезает здесь, а не у РП при открытии файла.
 *
 * Ориентация — альбомная: в строке до 8 колонок.
 * Дополнительно (details=true) под таблицей печатается состав каждой заявки.
 */

const PizZip = require('pizzip');

const STATUS_LABEL = {
  draft: 'Черновик',
  exported: 'Скачан бланк',
  sent: 'Отправлено',
  received: 'Пропуск получен',
  cancelled: 'Отменена'
};

const TYPE_LABEL = {
  flight: 'Перелёт',
  ship: 'Корабль',
  pass_35srz: 'Пропуск 35 СРЗ',
  pass_mmrp: 'Пропуск ММРП',
  pass_mlsp: 'Пропуск МЛСП',
  pass_fsb: 'Пропуск ФСБ'
};

const PAGE_W = 16838; // A4 landscape, twips
const PAGE_H = 11906;
const TABLE_W = 15000;

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function ruDate(v) {
  if (!v) return '';
  // pg отдаёт DATE как объект Date — приводим его, а не режем String(Date)
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const d = String(v.getDate()).padStart(2, '0');
    const m = String(v.getMonth() + 1).padStart(2, '0');
    return `${d}.${m}.${v.getFullYear()}`;
  }
  const s = String(v).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : s;
}

function period(a) {
  const from = ruDate(a.date_from);
  const to = ruDate(a.date_to);
  if (from && to && from !== to) return `${from} — ${to}`;
  return from || to || '—';
}

function cell(text, opts) {
  const o = opts || {};
  const width = o.width || 1500;
  const bold = o.bold ? '<w:b/>' : '';
  const shade = o.shade
    ? `<w:shd w:val="clear" w:color="auto" w:fill="${o.shade}"/>`
    : '';
  const align = o.align ? `<w:jc w:val="${o.align}"/>` : '';
  return '<w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/>'
    + '<w:vAlign w:val="center"/>' + shade + '</w:tcPr>'
    + '<w:p><w:pPr><w:spacing w:before="30" w:after="30"/>' + align + '</w:pPr>'
    + '<w:r><w:rPr>' + bold + '<w:sz w:val="18"/></w:rPr>'
    + '<w:t xml:space="preserve">' + esc(text) + '</w:t></w:r></w:p></w:tc>';
}

function para(text, opts) {
  const o = opts || {};
  const size = o.size || 22;
  const bold = o.bold ? '<w:b/>' : '';
  const align = o.align ? `<w:jc w:val="${o.align}"/>` : '';
  const spaceBefore = o.before || 0;
  const spaceAfter = o.after != null ? o.after : 120;
  if (!text) {
    return '<w:p><w:pPr><w:spacing w:before="' + spaceBefore
      + '" w:after="' + spaceAfter + '"/></w:pPr></w:p>';
  }
  return '<w:p><w:pPr><w:spacing w:before="' + spaceBefore + '" w:after="'
    + spaceAfter + '"/><w:keepLines/>' + align + '</w:pPr>'
    + '<w:r><w:rPr>' + bold + '<w:sz w:val="' + size + '"/></w:rPr>'
    + '<w:t xml:space="preserve">' + esc(text) + '</w:t></w:r></w:p>';
}

const COLUMNS = [
  { key: 'id', label: '№', width: 800, align: 'center' },
  { key: 'app_type_label', label: 'Тип', width: 2100 },
  { key: 'period', label: 'Период', width: 2400 },
  { key: 'people_count', label: 'Людей', width: 800, align: 'center' },
  { key: 'outgoing_number', label: 'Исх. №', width: 1700 },
  { key: 'status_label', label: 'Статус', width: 1900 },
  { key: 'contract_number', label: 'Договор', width: 3400 },
  { key: 'curator', label: 'Куратор', width: 1900 }
];

function cellValue(app, col) {
  if (col.key === 'period') return period(app);
  if (col.key === 'app_type_label') return app.app_type_label || TYPE_LABEL[app.app_type] || app.app_type;
  if (col.key === 'status_label') return app.status_label || STATUS_LABEL[app.status] || app.status;
  if (col.key === 'people_count') {
    const n = app.people_count != null
      ? app.people_count
      : (Array.isArray(app.people) ? app.people.length : '');
    return n === '' ? '—' : String(n);
  }
  if (col.key === 'outgoing_number') return app.outgoing_number || '—';
  return app[col.key] == null ? '' : String(app[col.key]);
}

function appsTable(apps) {
  const head = '<w:tr><w:trPr><w:tblHeader/></w:trPr>'
    + COLUMNS.map((c) => cell(c.label, {
      bold: true, shade: 'E8EEF7', width: c.width, align: 'center'
    })).join('')
    + '</w:tr>';

  const body = apps.map((a) => '<w:tr><w:trPr><w:cantSplit/></w:trPr>'
    + COLUMNS.map((c) => cell(cellValue(a, c), { width: c.width, align: c.align })).join('')
    + '</w:tr>').join('');

  return '<w:tbl><w:tblPr><w:tblW w:w="' + TABLE_W + '" w:type="dxa"/>'
    + '<w:tblLayout w:type="fixed"/>'
    + '<w:tblBorders>'
    + '<w:top w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:left w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:bottom w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:right w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:insideH w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:insideV w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '</w:tblBorders></w:tblPr><w:tblGrid>'
    + COLUMNS.map((c) => '<w:gridCol w:w="' + c.width + '"/>').join('')
    + '</w:tblGrid>' + head + body + '</w:tbl>';
}

function peopleTable(app) {
  const people = Array.isArray(app.people) ? app.people : [];
  if (!people.length) return para('Состав не указан.', { size: 18, after: 120 });

  const cols = [
    { label: '№', width: 700, field: (p, i) => String(i + 1) },
    { label: 'ФИО', width: 4600, field: (p) => p.fio || '' },
    { label: 'Должность', width: 3600, field: (p) => p.position || '' },
    { label: 'Телефон', width: 2200, field: (p) => p.phone || '' },
    { label: 'МВЗ', width: 2200, field: (p) => p.mvz || app.mvz || '' }
  ];

  const head = '<w:tr><w:trPr><w:tblHeader/></w:trPr>'
    + cols.map((c) => cell(c.label, { bold: true, shade: 'F2F6FC', width: c.width })).join('')
    + '</w:tr>';
  const body = people.map((p, i) => '<w:tr><w:trPr><w:cantSplit/></w:trPr>'
    + cols.map((c) => cell(c.field(p, i), { width: c.width })).join('')
    + '</w:tr>').join('');

  return '<w:tbl><w:tblPr><w:tblW w:w="13300" w:type="dxa"/>'
    + '<w:tblLayout w:type="fixed"/>'
    + '<w:tblBorders>'
    + '<w:top w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:left w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:bottom w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:right w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:insideH w:val="single" w:sz="4" w:color="EDEDED"/>'
    + '<w:insideV w:val="single" w:sz="4" w:color="EDEDED"/>'
    + '</w:tblBorders></w:tblPr><w:tblGrid>'
    + cols.map((c) => '<w:gridCol w:w="' + c.width + '"/>').join('')
    + '</w:tblGrid>' + head + body + '</w:tbl>';
}

function summaryLines(apps) {
  const count = (fn) => apps.filter(fn).length;
  const byType = Object.keys(TYPE_LABEL)
    .map((t) => ({ t, n: count((a) => a.app_type === t) }))
    .filter((x) => x.n > 0);
  return 'Всего заявок: ' + apps.length
    + ' · получено: ' + count((a) => a.status === 'received')
    + ' · отправлено: ' + count((a) => a.status === 'sent')
    + ' · черновики и бланки: ' + count((a) => a.status === 'draft' || a.status === 'exported')
    + (byType.length ? '. По типам: ' + byType.map((x) => TYPE_LABEL[x.t] + ' — ' + x.n).join(', ') : '');
}

/**
 * @param {object} opts
 * @param {Array} opts.apps        заявки (уже обогащённые подписями)
 * @param {string} [opts.title]
 * @param {boolean} [opts.details] печатать состав каждой заявки
 * @param {string} [opts.generatedAt]
 * @returns {Promise<Buffer>}
 */
async function buildApplicationsDocx(opts) {
  const o = opts || {};
  const apps = Array.isArray(o.apps) ? o.apps : [];
  const withDetails = !!o.details;
  const Title = o.title || 'Заявки на пропуски и транспорт · МЛСП «Приразломная»';
  const stamp = o.generatedAt || new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });

  let body = para(Title, { size: 32, bold: true, align: 'center', after: 60 });
  body += para('Сформировано ' + stamp + ' · ASGARD CRM', {
    size: 16, align: 'center', after: 180
  });
  body += para(summaryLines(apps), { size: 18, after: 180 });

  body += appsTable(apps);
  body += para('', { after: 160 });

  if (withDetails && apps.length) {
    body += para('Состав заявок', { size: 26, bold: true, after: 120 });
    for (const a of apps) {
      const head = 'Заявка №' + a.id + ' · ' + cellValue(a, { key: 'app_type_label' })
        + ' · ' + period(a)
        + ' · ' + cellValue(a, { key: 'status_label' })
        + (a.outgoing_number ? ' · исх. ' + a.outgoing_number : '');
      body += para(head, { size: 22, bold: true, before: 140, after: 60 });
      if (a.contract_number) {
        body += para('Договор: ' + a.contract_number, { size: 18, after: 60 });
      }
      body += peopleTable(a);
      body += para('', { after: 120 });
    }
  }

  body += para('Документ сформирован в ASGARD CRM.', {
    size: 16, align: 'right', before: 120
  });

  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + body
    + '<w:sectPr><w:pgSz w:w="' + PAGE_W + '" w:h="' + PAGE_H + '" w:orient="landscape"/>'
    + '<w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="850"/>'
    + '</w:sectPr></w:body></w:document>';

  const zip = new PizZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.file('word/document.xml', xml);
  zip.file('word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>');

  const Docxtemplater = require('docxtemplater');
  // Свои разделители: в текстах (предмет договора, примечания) могут быть фигурные скобки.
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    delimiters: { start: '⟦', end: '⟧' }
  });
  doc.render({});
  return doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function filenameForApplications(date) {
  const d = String(date || new Date().toISOString()).slice(0, 10);
  return `MLSP_applications_${d}.docx`;
}

module.exports = {
  buildApplicationsDocx,
  filenameForApplications,
  STATUS_LABEL,
  TYPE_LABEL
};
