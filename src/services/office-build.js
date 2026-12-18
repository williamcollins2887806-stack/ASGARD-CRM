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

module.exports = { buildXlsxBuffer, buildDocxBuffer, buildPdfBuffer, escXml };
