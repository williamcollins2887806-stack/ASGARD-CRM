'use strict';

/**
 * invoice-doc-text.js — текст счёта из файла ЛЮБОГО типа.
 *
 * ── Зачем (04.12.2026, заказчик) ─────────────────────────────────────────────
 * «Ворд и эксель файлы нельзя согласовать — модалка их не видит ни в телефоне,
 * ни на компе. Сделай, чтобы любой тип файла обрабатывался».
 *
 * Дефект был не в валидаторе загрузки (он принимал .doc/.docx/.xls/.xlsx), а в
 * РАЗБОРЕ. В `payment-invoices.js` стояли две руки написанные ветки:
 *
 *     if (pdf)      → ocrPdfPath
 *     else if (png|jpg|webp) → ocrImageBuffer
 *     else return { ok:false, reason:'unsupported_type' }
 *
 * То есть Word/Excel доезжали до диска, карточка создавалась — и всё. Текст не
 * извлекался, поля оставались пустыми, отправка блокировалась «нет поставщика».
 * Второе место (`POST /:id/recognize`) вообще считало «всё, что не PDF — это
 * JPEG» и скармливало .docx в OCR как картинку.
 *
 * Здесь ОДНА точка правды: расширение/сигнатура → нужный экстрактор. Ей
 * пользуются и `recognizeAndFill`, и `/recognize`, и превью — чтобы фронты и
 * бэкенд не разъезжались (класс D-369/D-544).
 *
 * ── Принципы ────────────────────────────────────────────────────────────────
 * 1. **Файл не теряется никогда.** Не смогли извлечь текст — возвращаем
 *    `{ok:false}` с понятной причиной. Карточка и файл остаются, человек
 *    заполняет поля руками. Ошибка разбора не должна ломать отправку.
 * 2. **Ничего не выдумываем.** Текст берём из документа; OCR — только когда
 *    текстового слоя нет (сканы, картинки внутри Word).
 * 3. **Границы затрат.** Архивы и «тяжёлые» форматы ограничены по размеру,
 *    глубине и числу картинок: один файл не должен занимать очередь на минуты.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');

/** Картинки: их читает OCR, не текстовые экстракторы. */
const IMAGE_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
]);

/** Форматы, где текст достаётся из структуры файла (без OCR). */
const OFFICE_EXT = new Set([
  '.doc', '.docx', '.rtf', '.odt',
  '.xls', '.xlsx', '.csv', '.ods',
  '.txt', '.tsv',
]);

/** Презентации и «прочее» — читаем через LibreOffice, если он есть. */
const OTHER_DOC_EXT = new Set(['.ppt', '.pptx', '.odp']);

/** Служебный потолок: файл больше этого в память целиком не читаем. */
const MAX_BUFFER = 80 * 1024 * 1024;
/** Потолок текста: счёт — это документ, а не книга. */
const MAX_TEXT = 400000;
/** Сколько картинок вытаскиваем из Word/архива. */
const MAX_EMBEDDED_IMAGES = 6;
/** Картинка меньше этого — иконка/линейка, не скан. */
const MIN_IMAGE_BYTES = 2048;

/** Кэш текста для превью: один и тот же файл не разбираем на каждый запрос. */
const textCache = new Map();
const TEXT_CACHE_MAX = 40;

function extOf(name) {
  return String(path.extname(String(name || (name || ''))) || '').toLowerCase();
}

/** Расширение по имени файла на диске (у нас имена каноничные: `<ts>_<stem><ext>`). */
function fileExt(fullPath, fileName) {
  const fromName = String(path.extname(String(fileName || ''))).toLowerCase();
  if (fromName) return fromName;
  return String(path.extname(String(fullPath || ''))).toLowerCase();
}

/**
 * Что это на самом деле. Имя из БД могло быть переименовано человеком
 * («счёт от поставщика»), поэтому сигнатура важнее расширения — но только
 * когда сигнатура однозначна.
 */
function sniffKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'pdf'; // %PDF
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image';
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return 'image';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[6] === 0x57 && buf[7] === 0x45) return 'image'; // RIFF/WEBP
  if (buf[0] === 0x50 && buf[1] === 0x4b) return 'zip'; // PK — docx/xlsx/odt/архив
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf
    && buf[4] === 0x27 && buf[5] === 0x1c) return '7z'; // 7z-архив
  if (buf.length >= 4 && buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) return 'rar';
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return 'ole'; // doc/xls/ppt
  return null;
}

function isProbablyText(buf) {
  const head = buf.slice(0, 4096);
  let bad = 0;
  for (let i = 0; i < head.length; i += 1) {
    const b = head[i];
    if (b === 0) return false;
    if (b < 9) bad += 1;
  }
  return bad / Math.max(1, head.length) < 0.01;
}

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.tif': 'image/tiff', '.tiff': 'image/tiff',
};

/* ─────────────────────────── извлечение текста ─────────────────────────── */

/** PDF: текстовый слой, при его отсутствии — OCR (общий контур почты). */
async function textFromPdf(fullPath, fileName, onProgress) {
  const ocr = require('./pdf-ocr');
  const res = await ocr.ocrPdfPath(fullPath, fileName, {
    dpi: 200, retryEmptyDpi: 0,
    // Прогресс страниц OCR для ленты чата (17.12.2026).
    onProgress: typeof onProgress === 'function' ? onProgress : undefined
  });
  const text = String((res && res.text) || '').trim();
  // engine: был ли текст из текстового слоя или получен OCR-ом. Раньше всегда
  // возвращали 'pdf' — и Мимир после распознавания скана говорил РП
  // «текстовый слой есть» (17.12.2026). Источник лежит в diagnostics.source.
  const src = String((res && res.diagnostics && res.diagnostics.source) || '').toLowerCase();
  const engine = (src === 'text_layer') ? 'pdf' : 'pdf_ocr';
  return { text, engine };
}

/** Картинка: OCR скана (tesseract/RouterAI — как в почтовом intake). */
async function textFromImage(buf, fullPath, fileName) {
  const ocr = require('./pdf-ocr');
  const ext = fileExt(fullPath, fileName);
  const mime = MIME_BY_EXT[ext] || null;
  const res = await ocr.ocrImageBuffer(buf, mime, fileName || path.basename(String(fullPath)));
  return { text: String(ocr.ocrTextOf(res) || '').trim(), engine: 'image_ocr' };
}

/**
 * Word → текст. Собираем из HTML, а не из `extractRawText`.
 *
 * ── Почему не extractRawText (найдено на своём же тесте 04.12.2026) ─────────
 * `extractRawText` отдаёт КАЖДУЮ ячейку таблицы отдельной строкой:
 *
 *     1
 *     Дрель аккумуляторная Makita DDF482
 *     шт
 *     2
 *     8000,00
 *     16000,00
 *
 * Разбор позиций видит в этом «1 / Дрель… / шт / 2» отдельную позицию, а из
 * строки «Бур SDS-plus 8x160 / шт / 10 / 300,00 / 3000,00» вытаскивает
 * «Бур SDS-plus, 8 шт по 160» — итог позиций расходится с суммой счёта
 * (19 160 против 19 000), и согласование блокируется на ровном месте.
 *
 * Поэтому берём HTML (`convertToHtml`), где `<tr>` и `<td>` сохранены, и
 * склеиваем: строка таблицы → «a | b | c», абзац → строка. Тогда каждая
 * позиция остаётся ОДНОЙ строкой, как в PDF-таблицах.
 */
async function textFromDocx(buf, fileName) {
  const mammoth = require('mammoth');
  let html = '';
  try {
    const m = await mammoth.convertToHtml({ buffer: buf });
    html = String((m && m.value) || '');
  } catch (_) { html = ''; }

  let body = '';
  if (html) body = htmlToStructuredText(html);
  if (!body.trim()) {
    // HTML не собрался — плоский текст лучше, чем ничего.
    try {
      const m2 = await mammoth.extractRawText({ buffer: buf });
      body = String((m2 && m2.value) || '').trim();
    } catch (_) { body = ''; }
  }

  // Скан, вставленный картинкой: текста нет вовсе — читаем изображения.
  let images = '';
  if (body.trim().length < 40) {
    images = await textFromDocxImages(buf, fileName);
  }

  const text = [body, images].filter((s) => String(s || '').trim()).join('\n\n').trim();
  return { text, engine: images ? 'docx+ocr' : 'docx' };
}

/**
 * HTML из mammoth → текст, где строка таблицы остаётся ОДНОЙ строкой.
 * Ячейки разделяем « | » — ровно тот формат, который понимает разбор позиций.
 */
function htmlToStructuredText(html) {
  // Блоки кода/скриптов в HTML от Word не бывает, но вырезать безопасно.
  let s = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');

  // Таблицы → построчно. Делаем ДО общей чистки тегов, иначе `<td>` не различить.
  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, inner) => {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr;
    while ((tr = trRe.exec(inner)) !== null) {
      const cells = [];
      const tdRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let td;
      while ((td = tdRe.exec(tr[1])) !== null) cells.push(htmlCellToText(td[1]));
      // Хвостовые пустые ячейки в счёте не несут данных.
      let last = cells.length - 1;
      while (last >= 0 && !cells[last]) last -= 1;
      if (last >= 0) rows.push(cells.slice(0, last + 1).join(' | '));
    }
    return '\n' + rows.join('\n') + '\n';
  });

  // Абзацы и переносы — в переводы строк, остальные теги вон.
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const c = parseInt(n, 10);
      return Number.isFinite(c) && c > 0 ? String.fromCharCode(c) : ' ';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');

  return s.trim();
}

/** Текст одной ячейки таблицы Word. */
function htmlCellToText(fragment) {
  return String(fragment || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Word со сканами внутри: word/media/* → OCR. Ограничено числом и размером. */
async function textFromDocxImages(buf, fileName) {
  let JSZip = null;
  try { JSZip = require('jszip'); } catch (_) { return ''; }
  if (!JSZip) return '';
  const out = [];
  try {
    const zip = await JSZip.loadAsync(buf);
    const media = Object.keys(zip.files)
      .filter((p) => /^word\/media\//i.test(p) && /\.(png|jpe?g|gif|bmp|tiff?)$/i.test(p))
      .sort()
      .slice(0, MAX_EMBEDDED_IMAGES);
    const ocr = require('./pdf-ocr');
    for (let i = 0; i < media.length; i += 1) {
      const data = await zip.files[media[i]].async('nodebuffer');
      if (!data || data.length < MIN_IMAGE_BYTES) continue;
      const mime = /\.png$/i.test(media[i]) ? 'image/png' : 'image/jpeg';
      const res = await ocr.ocrImageBuffer(data, mime, `${fileName || 'docx'}#${i + 1}`);
      const t = String(ocr.ocrTextOf(res) || '').trim();
      if (t.length > 30) out.push(`[ИЗОБРАЖЕНИЕ ${i + 1} из ${media.length}]\n${t}`);
    }
  } catch (_) { return ''; }
  return out.join('\n\n');
}

/** Excel: сетка листов. Строка = позиция, ячейки через « | » (нужно разбору lines). */
async function textFromSpreadsheet(buf, fileName) {
  const ext = fileExt(null, fileName);
  const rowCount = require('./table-row-count');
  let sheets = null;
  if (ext === '.xlsx' || ext === '.xlsm') {
    try { sheets = await rowCount.gridFromXlsx(buf); } catch (_) { sheets = null; }
  }
  if (!sheets || !sheets.length) {
    try { sheets = rowCount.gridFromSheetJs(buf, fileName); } catch (_) { sheets = null; }
  }
  if (!sheets || !sheets.length) return { text: '', engine: 'spreadsheet' };

  const blocks = [];
  for (const sh of sheets) {
    const rows = [];
    for (const row of (sh.rows || [])) {
      const cells = (Array.isArray(row) ? row : []).map((c) => (c == null ? '' : String(c).trim()));
      let last = cells.length - 1;
      while (last >= 0 && !cells[last]) last -= 1;
      if (last < 0) continue;
      rows.push(cells.slice(0, last + 1).join(' | '));
    }
    if (rows.length) blocks.push(`=== ${sh.name || 'лист'} ===\n${rows.join('\n')}`);
  }
  return { text: blocks.join('\n'), engine: 'spreadsheet' };
}

/** Текст/CSV: UTF-8, при мусоре — cp1251 (1С и старые выгрузки). */
function textFromPlain(buf) {
  const utf8 = buf.toString('utf8');
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 3) {
    try {
      const iconv = require('iconv-lite');
      return { text: iconv.decode(buf, 'win1251'), engine: 'text:cp1251' };
    } catch (_) { /* остаёмся на utf8 */ }
  }
  return { text: utf8.replace(/^\uFEFF/, ''), engine: 'text' };
}

/** RTF — через настоящий распаковщик, а не «как обычный текст». */
function textFromRtf(buf) {
  try {
    const { rtfToText } = require('./rtf-text');
    return { text: String(rtfToText(buf) || '').trim(), engine: 'rtf' };
  } catch (_) {
    return { text: '', engine: 'rtf' };
  }
}

/** HTML-файл с расширением .doc (выгрузки ЭТП «Save as HTML»). */
function textFromHtmlDoc(buf) {
  const html = buf.toString('utf8');
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, engine: 'html' };
}

/**
 * LibreOffice → txt. Единственный путь для .doc (OLE2), .odt, .ppt и любого
 * формата, который мы не разбираем нативно. На Windows локально LibreOffice
 * может отсутствовать — тогда честно возвращаем пусто (файл не теряется).
 */
async function textViaLibreOffice(buf, srcExt) {
  let lo = null;
  try { lo = require('./libreoffice'); } catch (_) { return ''; }
  const bin = lo.findBinarySync();
  if (!bin) return '';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invtext-'));
  const profile = path.join(tmpDir, 'prof');
  fs.mkdirSync(profile, { recursive: true });
  try {
    const src = path.join(tmpDir, 'in' + (srcExt || '.bin'));
    fs.writeFileSync(src, buf);
    const r = lo.runSofficeSync(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', 'txt:Text (encoded):UTF8',
      '--outdir', tmpDir, src,
    ], { timeoutMs: 90000, sweepMarker: profile });
    if (r.error || r.status !== 0) return '';
    const made = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.txt'));
    if (!made) return '';
    const text = fs.readFileSync(path.join(tmpDir, made), 'utf8').replace(/^\uFEFF/, '');
    return String(text || '').trim();
  } catch (_) {
    return '';
  } finally {
    try { lo.sweepByMarker(profile); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * Архив: ищем внутри документы и разбираем их.
 * Без этого zip давал «тип файла не поддерживается», хотя человек просто
 * приложил выгрузку ЭДО. Расширено 18.12.2026: .7z/.rar (в проде есть 7z),
 * до 3 документов вместо одного — в архиве ТЗ лежит несколько файлов.
 */
async function textFromArchive(buf, fileName, depth) {
  if (depth > 0) return '';
  let AdmZip = null;
  try { AdmZip = require('adm-zip'); } catch (_) { return ''; }
  let zip = null;
  try { zip = new AdmZip(buf); } catch (_) { return ''; }
  const entries = zip.getEntries()
    .filter((e) => !e.isDirectory)
    .filter((e) => {
      const e2 = extOf(e.entryName);
      return IMAGE_EXT.has(e2) || OFFICE_EXT.has(e2) || e2 === '.pdf';
    })
    .filter((e) => Number(e.header && e.header.size) > 0
      && Number(e.header && e.header.size) < 25 * 1024 * 1024)
    .sort((a, b) => Number(b.header.size) - Number(a.header.size))
    .slice(0, 3);
  if (!entries.length) return '';
  const parts = [];
  for (const ent of entries) {
    try {
      const data = ent.getData();
      const inner = await extractFromBuffer(data, ent.entryName, 1);
      if (inner && inner.ok && inner.text && inner.text.trim()) {
        parts.push('=== ' + ent.entryName + ' ===\n' + inner.text);
      }
      if (parts.join('\n').length > 120000) break;
    } catch (_) { /* следующий файл */ }
  }
  return parts.join('\n\n');
}

/**
 * .7z / .rar через системный 7z (на проде /usr/bin/7z, unrar тоже есть).
 * Возвращает текст до 3 документов внутри. На Windows без 7z — честно пусто.
 */
async function textFrom7z(buf, fileName, depth) {
  if (depth > 0) return '';
  const { execFile } = require('child_process');
  const bin = find7zBinary();
  if (!bin) return '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv7z-'));
  try {
    const ext = extOf(fileName) || '.7z';
    const src = path.join(tmpDir, 'in' + ext);
    fs.writeFileSync(src, buf);
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    await new Promise((resolve) => {
      execFile(bin, ['x', '-y', '-o' + outDir, src], {
        timeout: 90000, maxBuffer: 4 * 1024 * 1024
      }, () => resolve());
    });
    const files = [];
    const walk = (dir) => {
      let items = [];
      try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const it of items) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) { walk(full); continue; }
        const e2 = extOf(it.name);
        if (!(IMAGE_EXT.has(e2) || OFFICE_EXT.has(e2) || e2 === '.pdf')) continue;
        let sz = 0;
        try { sz = fs.statSync(full).size; } catch (_) { sz = 0; }
        if (sz > 0 && sz < 25 * 1024 * 1024) files.push({ full, name: it.name, size: sz });
      }
    };
    walk(outDir);
    files.sort((a, b) => b.size - a.size);
    const parts = [];
    for (const f of files.slice(0, 3)) {
      try {
        const innerBuf = await fsp.readFile(f.full);
        const inner = await extractFromBuffer(innerBuf, f.name, 1);
        if (inner && inner.ok && inner.text && inner.text.trim()) {
          parts.push('=== ' + f.name + ' ===\n' + inner.text);
        }
        if (parts.join('\n').length > 120000) break;
      } catch (_) { /* следующий */ }
    }
    return parts.join('\n\n');
  } catch (_) {
    return '';
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

let _7zBin = undefined;
function find7zBinary() {
  if (_7zBin !== undefined) return _7zBin;
  _7zBin = '';
  const { spawnSync } = require('child_process');
  for (const cand of ['7z', '7za', '7zz']) {
    try {
      const r = spawnSync(cand, ['i'], { stdio: 'ignore', timeout: 4000 });
      if (r && r.status === 0) { _7zBin = cand; break; }
    } catch (_) { /* пробуем следующий */ }
  }
  return _7zBin;
}

/** Ядро: буфер + имя → текст. Вынесено, чтобы архив мог рекурсивно позвать. */
/**
 * Текст документа с кэшем по (путь, размер, mtime).
 *
 * ── Зачем (17.12.2026, живой тест OCR) ───────────────────────────────────
 * Скан без текстового слоя (15 стр.) распознавался ~110 с. После чтения
 * `read_file` модель вызывала `find_in_document` по тому же имени — тот шёл
 * через `loadDocumentText` и, когда `ocr_text` в базе пуст, снова гонял
 * vision-OCR с нуля. Один разговор — два полных OCR.
 *
 * Теперь `loadDocumentText` кэширует извлечённый текст на 40 файлов (тот же
 * кэш, что у `extractForPreviewCached`), а `find_in_document` для найденного
 * файла на диске (uploads/agent_files) читает через кэширующий
 * `extractForPreviewCached`. OCR файла выполняется один раз в процессе.
 *
 * @param {string} fullPath
 * @param {string} fileName
 * @returns {Promise<{ok:boolean, text:string, engine:string, ext:string|null,
 *   sniffed:string|null, reason?:string}>}
 */
async function extractTextCached(fullPath, fileName, onProgress) {
  const extract = require('./invoice-doc-text');
  if (typeof extract.extractForPreviewCached === 'function') {
    return extract.extractForPreviewCached(fullPath, fileName, onProgress);
  }
  if (typeof extract.extractInvoiceFileText === 'function') {
    return extract.extractInvoiceFileText(fullPath, fileName, onProgress);
  }
  return { ok: false, text: '', engine: 'none', error: 'экстрактор текста недоступен' };
}

async function extractFromBuffer(buf, fileName, depth = 0, onProgress) {
  const ext = fileExt(null, fileName);
  const sign = sniffKind(buf);
  const diag = { ext: ext || null, sniffed: sign || null };

  // Порядок: расширение → сигнатура → «похоже на текст».
  // Расширение первое, потому что оно каноничное (его поставили мы на загрузке).

  if (ext === '.pdf' || (!ext && sign === 'pdf')) {
    // Для PDF функция работает с путём; буфер пишем во временный файл.
    const tmp = path.join(os.tmpdir(), `invpdf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.pdf`);
    try {
      await fsp.writeFile(tmp, buf);
      const r = await textFromPdf(tmp, fileName, onProgress);
      return { ok: !!r.text, text: r.text, engine: r.engine, ...diag };
    } finally {
      try { await fsp.unlink(tmp); } catch (_) {}
    }
  }

  if (IMAGE_EXT.has(ext) || (!ext && sign === 'image')) {
    const r = await textFromImage(buf, null, fileName || 'invoice.jpg');
    return { ok: !!r.text, text: r.text, engine: r.engine, ...diag };
  }

  if (ext === '.docx' || (sign === 'zip' && /\.docx$/i.test(fileName || ''))) {
    const r = await textFromDocx(buf, fileName);
    if (r.text) return { ok: true, text: r.text, engine: r.engine, ...diag };
    const viaLo = await textViaLibreOffice(buf, '.docx');
    return { ok: !!viaLo, text: viaLo, engine: 'libreoffice', ...diag };
  }

  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls' || ext === '.csv' || ext === '.tsv' || ext === '.ods') {
    const r = await textFromSpreadsheet(buf, fileName);
    if (r.text) return { ok: true, text: r.text, engine: r.engine, ...diag };
    // .xls (OLE2) и битые книги: конвертация в xlsx и повтор.
    if (ext === '.xls' || ext === '.ods') {
      const txt = await textViaLibreOffice(buf, ext);
      return { ok: !!txt, text: txt, engine: 'libreoffice', ...diag };
    }
    const txt = await textViaLibreOffice(buf, ext);
    return { ok: !!txt, text: txt, engine: 'libreoffice', ...diag };
  }

  if (ext === '.rtf') {
    const r = textFromRtf(buf);
    return { ok: !!r.text, text: r.text, engine: r.engine, ...diag };
  }

  if (ext === '.txt') {
    const r = textFromPlain(buf);
    return { ok: !!r.text.trim(), text: r.text, engine: r.engine, ...diag };
  }

  if (ext === '.doc') {
    // .doc с ЭТП — это HTML или RTF с чужим расширением.
    const head = buf.slice(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (head.startsWith('<html') || head.startsWith('<!doctype') || head.includes('urn:schemas-microsoft-com:office:word')) {
      const r = textFromHtmlDoc(buf);
      if (r.text) return { ok: true, text: r.text, engine: r.engine, ...diag };
    }
    if (head.startsWith('{\\rtf')) {
      const r = textFromRtf(buf);
      if (r.text) return { ok: true, text: r.text, engine: r.engine, ...diag };
    }
    const txt = await textViaLibreOffice(buf, '.doc');
    return { ok: !!txt, text: txt, engine: 'libreoffice', ...diag };
  }

  if (OTHER_DOC_EXT.has(ext)) {
    const txt = await textViaLibreOffice(buf, ext);
    return { ok: !!txt, text: txt, engine: 'libreoffice', ...diag };
  }

  if (ext === '.zip' || sign === 'zip') {
    const txt = await textFromArchive(buf, fileName, depth);
    if (txt) return { ok: true, text: txt, engine: 'archive', ...diag };
    return { ok: false, text: '', engine: 'archive', reason: 'archive_no_document', ...diag };
  }

  if (ext === '.7z' || sign === '7z' || ext === '.rar' || sign === 'rar') {
    const txt = await textFrom7z(buf, fileName, depth);
    if (txt) return { ok: true, text: txt, engine: '7z', ...diag };
    return { ok: false, text: '', engine: '7z', reason: 'archive_no_document', ...diag };
  }

  // Неизвестное расширение: пробуем «как текст» и LibreOffice.
  if (isProbablyText(buf)) {
    const r = textFromPlain(buf);
    if (r.text.trim().length >= 20) return { ok: true, text: r.text, engine: r.engine + ':sniff', ...diag };
  }
  const txt = await textViaLibreOffice(buf, ext || '.bin');
  if (txt) return { ok: true, text: txt, engine: 'libreoffice', ...diag };

  return { ok: false, text: '', engine: 'none', reason: 'unsupported_type', ...diag };
}

/**
 * Извлечь текст счёта из файла на диске.
 *
 * @param {string} fullPath — абсолютный путь
 * @param {string} [fileName] — имя из БД (оригинальное, для расширения/диагностики)
 * @returns {Promise<{ok:boolean, text:string, engine:string, ext:string|null,
 *   sniffed:string|null, reason?:string, message?:string}>}
 */
async function extractInvoiceFileText(fullPath, fileName, onProgress) {
  let buf;
  try {
    const st = await fsp.stat(fullPath);
    if (!st.isFile()) return fail('not_a_file');
    if (st.size === 0) return fail('empty_file');
    if (st.size > MAX_BUFFER) return fail('too_big');
    buf = await fsp.readFile(fullPath);
  } catch (_) {
    return fail('unreadable');
  }

  const name = fileName || path.basename(String(fullPath || ''));
  let r;
  try {
    r = await extractFromBuffer(buf, name, 0, onProgress);
  } catch (e) {
    return fail('extract_error', e && e.message);
  }
  const text = String((r && r.text) || '').slice(0, MAX_TEXT);
  if (!text.trim()) {
    return { ...fail(r && r.reason === 'archive_no_document' ? 'archive_no_document' : 'no_text'),
      engine: (r && r.engine) || 'none', ext: (r && r.ext) || null, sniffed: (r && r.sniffed) || null };
  }
  return {
    ok: true,
    text,
    engine: (r && r.engine) || 'none',
    ext: (r && r.ext) || null,
    sniffed: (r && r.sniffed) || null,
  };
}

/** Единый формат отказа: код + человеческий текст для UI. */
function fail(reason, detail) {
  return { ok: false, text: '', engine: 'none', reason, detail: detail || null, message: messageFor(reason) };
}

/** Причина → фраза для человека. Без технического жаргона. */
function messageFor(reason) {
  switch (String(reason || '')) {
    case 'no_text':
      return 'В файле не нашлось текста (похоже на скан без распознавания). Заполните поля вручную по файлу — он уже приложен к счёту.';
    case 'unsupported_type':
      return 'Этот формат не читается автоматически. Файл приложен — заполните поля вручную.';
    case 'archive_no_document':
      return 'В архиве не нашлось счёта (PDF, фото, Word или Excel). Распакуйте и приложите файл счёта.';
    case 'too_big':
      return 'Файл больше 80 МБ — приложите счёт поменьше (обычно хватает PDF или фото).';
    case 'empty_file':
      return 'Файл пустой. Приложите другой файл.';
    case 'unreadable':
    case 'not_a_file':
      return 'Не удалось открыть файл на сервере. Загрузите его заново.';
    case 'extract_error':
      return 'Не удалось разобрать файл. Он приложен — заполните поля вручную.';
    default:
      return 'Не удалось прочитать файл. Он приложен — заполните поля вручную.';
  }
}

/* ─────────────────────────────── превью ─────────────────────────────────── */

/**
 * Превью документа, который не PDF и не картинка (Word/Excel/текст).
 *
 * ── Почему картинка, а не текст ─────────────────────────────────────────────
 * Превью уже рисуется во всех трёх фронтах (десктоп-партия, карточка
 * директора/бухгалтера, мобильная шторка) как `<img src=".../preview">`.
 * Отдать вместо этого JSON значило бы переписать три вьюера и сломать то, что
 * работает. Поэтому текст рендерим в страницу и отдаём PNG — интерфейсы не
 * меняются, а человек видит, ЧТО система прочитала в его Word/Excel.
 *
 * @param {string} text
 * @returns {Promise<Buffer|null>} PNG или null, если отрендерить не удалось
 */
async function renderTextPreviewPng(text) {
  const body = String(text || '').slice(0, 6000).trim();
  if (!body) return null;

  let PDFDocument = null;
  try { PDFDocument = require('pdfkit'); } catch (_) { return null; }

  const fontPath = path.join(process.cwd(), 'public', 'assets', 'fonts', 'DejaVuSans.ttf');
  const hasFont = fs.existsSync(fontPath);

  let pdfBuf = null;
  try {
    pdfBuf = await new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({ size: 'A4', margins: { top: 34, bottom: 34, left: 38, right: 38 } });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        // DejaVuSans — кириллица. Без него PDF останется без русского текста.
        if (hasFont) doc.font(fontPath);
        doc.fontSize(9.5).text(body, { width: 519, lineGap: 1 });
        doc.end();
      } catch (e) { reject(e); }
    });
  } catch (_) { return null; }
  if (!pdfBuf || !pdfBuf.length) return null;

  // PDF → PNG первой страницы тем же poppler, что и OCR.
  let tmpDir = null;
  try {
    const ocr = require('./pdf-ocr');
    const { execFile } = require('child_process');
    const bin = ocr.PDFTOPPM_BIN || process.env.PDFTOPPM_BIN || 'pdftoppm';
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prev-'));
    const pdfPath = path.join(tmpDir, 'p.pdf');
    await fsp.writeFile(pdfPath, pdfBuf);
    const prefix = path.join(tmpDir, 'p');
    await new Promise((resolve, reject) => {
      execFile(bin, ['-png', '-r', '110', '-f', '1', '-l', '1', pdfPath, prefix],
        { timeout: 25000 }, (err) => (err ? reject(err) : resolve()));
    });
    const files = (await fsp.readdir(tmpDir)).filter((f) => f.endsWith('.png')).sort();
    if (!files.length) return null;
    return await fsp.readFile(path.join(tmpDir, files[0]));
  } catch (_) {
    return null;
  } finally {
    if (tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (_) {} }
  }
}

/**
 * ПРЕВЬЮ НАСТОЯЩЕГО ДОКУМЕНТА: Word/Excel/ODF → PDF (LibreOffice) → PNG.
 *
 * ── Почему переделано (05.12.2026, заказчик) ────────────────────────────────
 * «предпросмотр ворд и эксель файлов сломан. просто текст показывает а не
 * превью эксель и ворд».
 *
 * Первая версия рендерила в PDF ИЗВЛЕЧЁННЫЙ ТЕКСТ. Работало, но человек ждал
 * увидеть документ: таблицу с границами, шапку, реквизиты — а получал «поток
 * сознания» без оформления. Для счёта это плохо: бухгалтер сверяет реквизиты
 * ГЛАЗАМИ по бумаге, а не по выжимке.
 *
 * Теперь документ конвертирует LibreOffice — тот же, что разбирает старые .doc.
 * На проде 24.2.7.2, xls → PDF за ~1 сек. PNG рисуем из настоящей вёрстки.
 *
 * @param {string} fullPath — файл на диске
 * @param {string} fileName — исходное имя (для расширения)
 * @returns {Promise<{png:Buffer, source:'libreoffice'}|null>}
 */
async function renderDocumentPreviewPng(fullPath, fileName) {
  let lo = null;
  try { lo = require('./libreoffice'); } catch (_) { return null; }
  const bin = lo.findBinarySync();
  if (!bin) return null;   // локальный Windows без LibreOffice — фолбэк на текст

  const ext = fileExt(fullPath, fileName);
  // LibreOffice сам определяет формат по содержимому, расширение нужно только
  // для имени временного файла: без него он ругается на «unknown».
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docprev-'));
  const profile = path.join(tmpDir, 'prof');
  fs.mkdirSync(profile, { recursive: true });
  try {
    const src = path.join(tmpDir, 'in' + (ext || '.bin'));
    fs.copyFileSync(fullPath, src);

    const r = lo.runSofficeSync(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', 'pdf',
      '--outdir', tmpDir, src,
    ], { timeoutMs: 60000, sweepMarker: profile });
    if (r.error || r.status !== 0) {
      console.warn(`[preview] soffice failed (${ext}): status=${r.status} err=${String(r.stderr || r.error || '').slice(0, 200)}`);
      return null;
    }

    const made = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.pdf'));
    if (!made) {
      console.warn(`[preview] soffice сделал не PDF (${ext}): ${fs.readdirSync(tmpDir).join(', ').slice(0, 200)}`);
      return null;
    }

    // PDF → PNG первой страницы тем же poppler, что и OCR/preview PDF.
    const ocr = require('./pdf-ocr');
    const { execFile } = require('child_process');
    const pdftoppm = ocr.PDFTOPPM_BIN || process.env.PDFTOPPM_BIN || 'pdftoppm';
    const prefix = path.join(tmpDir, 'page');
    await new Promise((resolve, reject) => {
      execFile(pdftoppm, ['-png', '-r', '110', '-f', '1', '-l', '1', path.join(tmpDir, made), prefix],
        { timeout: 25000 }, (err) => (err ? reject(err) : resolve()));
    });
    const pages = fs.readdirSync(tmpDir).filter((f) => f.startsWith('page') && f.endsWith('.png')).sort();
    if (!pages.length) {
      console.warn(`[preview] pdftoppm не дал страниц (${ext}): ${fs.readdirSync(tmpDir).join(', ').slice(0, 200)}`);
      return null;
    }
    const png = fs.readFileSync(path.join(tmpDir, pages[0]));
    return { png, source: 'libreoffice' };
  } catch (e) {
    console.warn(`[preview] рендер документа (${ext}) упал: ${e && e.message}`);
    return null;
  } finally {
    try { lo.sweepByMarker(profile); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * Текст для превью с кэшем по (путь, размер, mtime).
   640| * Превью открывают многократно, а разбор Excel/OCR стоит секунды.
 */
async function extractForPreviewCached(fullPath, fileName, onProgress) {
  let key = String(fullPath);
  try {
    const st = await fsp.stat(fullPath);
    key = `${fullPath}|${st.size}|${Math.round(st.mtimeMs)}`;
    const hit = textCache.get(key);
    if (hit) return hit;
    const r = await extractInvoiceFileText(fullPath, fileName, onProgress);
    if (textCache.size >= TEXT_CACHE_MAX) {
      const first = textCache.keys().next().value;
      if (first) textCache.delete(first);
    }
    textCache.set(key, r);
    return r;
  } catch (_) {
    return fail('unreadable');
  }
}

module.exports = {
  extractInvoiceFileText,
  extractForPreviewCached,
  extractTextCached,
  renderDocumentPreviewPng,
  renderTextPreviewPng,
  messageFor,
  IMAGE_EXT,
  OFFICE_EXT,
  OTHER_DOC_EXT,
};
