'use strict';

/**
 * Извлечение текста из файлов для протоколов.
 *
 * Поддерживаемые форматы:
 *   .txt / .md / .csv  — UTF-8 с автоопределением BOM и cp1251
 *   .docx              — mammoth (уже в зависимостях, чистый JS)
 *   .pdf               — pdf-parse (уже в зависимостях)
 *
 * Зачем отдельный сервис, а не в роуте: тем же экстрактором пользуется
 * будущий разбор аудио/расшифровок, и его проще тестировать изолированно.
 */

const MAX_CHARS = 400_000;      // ~120k токенов; больше не отдаём ИИ целиком
const MAX_BYTES = 25 * 1024 * 1024;

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.log', '.rtf']);

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? '.' + m[1].toLowerCase() : '';
}

/** cp1251 → utf8, если текст пришёл в однобайтовой кодировке */
function decodeSmart(buf) {
  if (!buf || !buf.length) return '';
  // BOM UTF-8
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8');
  }
  // BOM UTF-16
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.slice(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.from(buf.slice(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const asUtf8 = buf.toString('utf8');
  // U+FFFD = битые последовательности → значит не UTF-8
  const bad = (asUtf8.match(/\uFFFD/g) || []).length;
  if (bad > Math.max(2, asUtf8.length * 0.002)) {
    try {
      const iconv = require('iconv-lite');
      if (iconv.encodingExists('win1251')) return iconv.decode(buf, 'win1251');
    } catch (_) { /* iconv нет — оставляем как есть */ }
  }
  return asUtf8;
}

function normalizeText(t) {
  let s = String(t || '');
  s = s.replace(/\r\n?/g, '\n');
  // схлопываем три и более пустых строк
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function assertSize(buf, name) {
  if (!buf || !buf.length) {
    const e = new Error('Файл пустой');
    e.statusCode = 400;
    throw e;
  }
  if (buf.length > MAX_BYTES) {
    const e = new Error('Файл больше 25 МБ — загрузите фрагмент или расшифровку текстом');
    e.statusCode = 413;
    throw e;
  }
}

/**
 * Извлечь текст из буфера.
 * @param {{buffer: Buffer, filename: string}} file
 * @returns {Promise<{text: string, ext: string, truncated: boolean, chars: number}>}
 */
async function extractText(file) {
  const filename = String(file?.filename || 'upload');
  const buf = file?.buffer;
  const ext = extOf(filename);

  assertSize(buf, filename);

  let text = '';

  if (TEXT_EXT.has(ext)) {
    text = decodeSmart(buf);
  } else if (ext === '.docx') {
    const mammoth = require('mammoth');
    const out = await mammoth.extractRawText({ buffer: buf });
    text = out?.value || '';
  } else if (ext === '.doc') {
    const e = new Error('Старый формат .doc не поддерживается — сохраните как .docx');
    e.statusCode = 415;
    throw e;
  } else if (ext === '.pdf') {
    const pdfParse = require('pdf-parse');
    const out = await pdfParse(buf);
    text = out?.text || '';
  } else if (ext === '.rtf') {
    text = stripRtf(decodeSmart(buf));
  } else {
    const e = new Error(`Формат ${ext || 'без расширения'} не поддерживается. Пришлите .txt, .md, .docx или .pdf`);
    e.statusCode = 415;
    throw e;
  }

  text = normalizeText(text);

  if (!text) {
    const e = new Error('В файле не нашлось текста. Если это скан — пришлите распознанный текст');
    e.statusCode = 422;
    throw e;
  }

  let truncated = false;
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS);
    truncated = true;
  }

  return { text, ext, truncated, chars: text.length };
}

/** Грубый, но достаточный разбор RTF для текстовых заметок */
function stripRtf(rtf) {
  return String(rtf || '')
    .replace(/\\par[d]?\s?/gi, '\n')
    .replace(/\\'([0-9a-f]{2})/gi, (_, hex) => {
      try {
        const iconv = require('iconv-lite');
        return iconv.decode(Buffer.from([parseInt(hex, 16)]), 'win1251');
      } catch (_) { return ''; }
    })
    .replace(/\{\\\*?[^{}]*\}/g, '')
    .replace(/\\[a-z]+-?\d*\s?/gi, '')
    .replace(/[{}]/g, '')
    .trim();
}

module.exports = {
  extractText,
  decodeSmart,
  normalizeText,
  stripRtf,
  extOf,
  MAX_CHARS,
  MAX_BYTES
};
