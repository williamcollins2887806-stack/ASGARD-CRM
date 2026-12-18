'use strict';
/**
 * office-build.js — сборка новых файлов (xlsx, docx, pdf) из содержимого.
 *
 * ── Зачем отдельный модуль ────────────────────────────────────────────────
 * Файлы создаются и в рабочей папке Мимира (`agent-file-tools.writeAgentFile`),
 * и в общей папке офиса (`shared-drive-ops.writeSharedFile`). Сборка OOXML/PDF
 * должна быть ОДНА: две копии разойдутся (напр., одна соберёт .docx как plain
 * text с расширением .docx — этот дефект уже ловили 02.12.2026).
 *
 * Кириллица в PDF — через DejaVuSans (`public/assets/fonts/DejaVuSans.ttf`),
 * как в письмах и отчётах. Без шрифта — честная ошибка, а не кракозябры.
 */
const fs = require('fs');
const path = require('path');

/** Экранирование XML-текста для OOXML. */
function escXml(v) {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Собрать настоящий .xlsx из строк (первая строка — заголовки).
 * @param {Array<Array>} rows
 * @param {string} [sheet]
 * @returns {Promise<Buffer>}
 */
async function buildXlsxBuffer(rows, sheet) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(String(sheet || 'Лист1').slice(0, 31));
  const list = Array.isArray(rows) ? rows : [];
  for (const r of list) ws.addRow(Array.isArray(r) ? r : [r]);
  if (list.length) {
    const head = ws.getRow(1);
    head.font = { bold: true };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  ws.columns.forEach((col) => {
    let w = 12;
    col.eachCell({ includeEmpty: false }, (cell) => {
      const len = String(cell.value == null ? '' : cell.value).length;
      if (len + 2 > w) w = Math.min(60, len + 2);
    });
    col.width = w;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * Собрать настоящий .docx из текста (пустая строка = новый абзац, `# ` = заголовок).
 * Библиотеку `docx` не используем: на проде её нет; JSZip уже в зависимостях.
 * @param {string} content
 * @returns {Promise<Buffer>}
 */
async function buildDocxBuffer(content) {
  const raw = String(content == null ? '' : content);
  const paras = raw.split(/\n{2,}/).filter((s) => s.trim());
  const bodyXml = paras.length
    ? paras.map((block, i) => block.split('\n').map((line) => {
      const isHead = /^#{1,3}\s+/.test(line) || (i === 0 && paras.length === 1 && line.length < 80);
      const text = line.replace(/^#{1,3}\s+/, '');
      return '<w:p><w:pPr>'
        + (isHead ? '<w:pStyle w:val="Heading1"/>' : '')
        + '</w:pPr><w:r><w:t xml:space="preserve">' + escXml(text) + '</w:t></w:r></w:p>';
    }).join('')).join('')
    : '<w:p/>';

  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.folder('_rels').file('.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.folder('word').file('document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + bodyXml
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1134" w:right="851" w:bottom="1134" w:left="1701"/></w:sectPr>'
    + '</w:body></w:document>');
  zip.folder('word').folder('_rels').file('document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Собрать простой PDF из текста (кириллица через DejaVuSans).
 * @param {string} content
 * @returns {Promise<Buffer>}
 */
async function buildPdfBuffer(content) {
  const PDFDocument = require('pdfkit');
  const fontPath = path.join(process.cwd(), 'public', 'assets', 'fonts', 'DejaVuSans.ttf');
  const boldPath = path.join(process.cwd(), 'public', 'assets', 'fonts', 'DejaVuSans-Bold.ttf');
  if (!fs.existsSync(fontPath)) {
    throw new Error('нет шрифта DejaVuSans.ttf — кириллицу в PDF собрать нечем');
  }
  const body = String(content == null ? '' : content);
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margins: { top: 42, bottom: 42, left: 46, right: 46 } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('R', fontPath);
      if (fs.existsSync(boldPath)) doc.registerFont('B', boldPath);
      doc.font('R').fontSize(10.5);
      const lines = body.split(/\r?\n/);
      for (const line of lines) {
        const isHead = /^#{1,3}\s+/.test(line);
        const text = line.replace(/^#{1,3}\s+/, '');
        if (isHead && fs.existsSync(boldPath)) doc.font('B').fontSize(13);
        else doc.font('R').fontSize(10.5);
        doc.text(text || ' ', { width: 503, lineGap: 2 });
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

/**
 * Собрать PDF-превью таблицы из .xls/.xlsx/.ods/.csv без LibreOffice.
 * Нужен, когда soffice падает на старых BIFF8-файлах с кириллицей в имени
 * (инцидент shared-drive/render КТТ.xls, 18.12.2026).
 *
 * @param {Buffer|string} input — буфер файла или абсолютный путь
 * @param {{maxRows?: number, maxCols?: number, title?: string}} [opts]
 * @returns {Promise<Buffer>}
 */
async function renderSpreadsheetPdf(input, opts) {
  const XLSX = require('xlsx');
  const o = opts || {};
  const maxRows = Math.min(Math.max(Number(o.maxRows) || 80, 1), 200);
  const maxCols = Math.min(Math.max(Number(o.maxCols) || 12, 1), 40);
  const buf = Buffer.isBuffer(input)
    ? input
    : fs.readFileSync(String(input));
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const sheetName = (wb.SheetNames && wb.SheetNames[0]) || 'Лист1';
  const ws = wb.Sheets[sheetName];
  const rows = ws
    ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false })
    : [];
  const clipped = rows.slice(0, maxRows).map((r) => {
    const arr = Array.isArray(r) ? r : [r];
    return arr.slice(0, maxCols).map((c) => String(c == null ? '' : c));
  });

  const PDFDocument = require('pdfkit');
  const fontPath = path.join(process.cwd(), 'public', 'assets', 'fonts', 'DejaVuSans.ttf');
  const boldPath = path.join(process.cwd(), 'public', 'assets', 'fonts', 'DejaVuSans-Bold.ttf');
  if (!fs.existsSync(fontPath)) {
    throw new Error('нет шрифта DejaVuSans.ttf — кириллицу в PDF собрать нечем');
  }

  const title = String(o.title || sheetName || 'Таблица').slice(0, 120);
  const colCount = Math.max(1, ...clipped.map((r) => r.length), 1);
  const pageW = 841.89; // A4 landscape
  const pageH = 595.28;
  const margin = 28;
  const usable = pageW - margin * 2;
  const colW = usable / colCount;

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: [pageW, pageH],
        margins: { top: margin, bottom: margin, left: margin, right: margin },
      });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('R', fontPath);
      if (fs.existsSync(boldPath)) doc.registerFont('B', boldPath);

      doc.font(fs.existsSync(boldPath) ? 'B' : 'R').fontSize(11)
        .text(title, margin, margin, { width: usable });
      if (rows.length > maxRows || (rows[0] && rows[0].length > maxCols)) {
        doc.font('R').fontSize(8).fillColor('#666666')
          .text(`показано до ${maxRows} строк × ${maxCols} столбцов (всего строк: ${rows.length})`, {
            width: usable,
          });
        doc.fillColor('#000000');
      }

      let y = doc.y + 8;
      const rowH = 14;
      for (let ri = 0; ri < clipped.length; ri++) {
        if (y + rowH > pageH - margin) {
          doc.addPage({ size: [pageW, pageH], margins: { top: margin, bottom: margin, left: margin, right: margin } });
          y = margin;
        }
        const row = clipped[ri];
        const isHead = ri === 0;
        doc.font(isHead && fs.existsSync(boldPath) ? 'B' : 'R').fontSize(8);
        for (let ci = 0; ci < colCount; ci++) {
          const cell = String(row[ci] == null ? '' : row[ci]);
          const x = margin + ci * colW;
          if (isHead) {
            doc.save();
            doc.rect(x, y - 2, colW, rowH).fill('#E8EEF7');
            doc.restore();
            doc.fillColor('#000000');
          }
          doc.text(cell.slice(0, 80), x + 2, y, {
            width: colW - 4,
            height: rowH - 2,
            ellipsis: true,
            lineBreak: false,
          });
        }
        y += rowH;
      }
      if (!clipped.length) {
        doc.font('R').fontSize(10).text('Пустая таблица', margin, y);
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

module.exports = {
  buildXlsxBuffer,
  buildDocxBuffer,
  buildPdfBuffer,
  renderSpreadsheetPdf,
  escXml,
};
