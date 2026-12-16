'use strict';
/**
 * attachment-text.js — извлечение текста из вложений входящей почты.
 *
 * ── Зачем (дефект 15.11.2026) ─────────────────────────────────────────────
 * Входящее письмо раскладывает файлы на диск (`uploads/mail/...`) и пишет
 * строку в `email_attachments`, но ТЕКСТ НЕ ИЗВЛЕКАЕТ. Колонка
 * `ai_extracted_text` пустая у всех: проверено на заявках 1016 и 1019 —
 * 8 файлов, у всех `text = 0`.
 *
 * Следствие: анализ заявки шёл БЕЗ ДОКУМЕНТОВ. Мимир видел только
 * `work_description` (322–1175 символов) и строил ДВ по описанию:
 * объёмов нет, часов нет, МТР нет. Заявку «нельзя просчитать» — а на
 * самом деле ТЗ с объёмами лежало рядом, просто не прочитано.
 *
 * ── Что делает ────────────────────────────────────────────────────────────
 * По `file_path` определяет тип и достаёт текст:
 *   PDF   → pdf-parse (текстовый слой), если пусто → pdf-ocr (скан);
 *   DOCX  → mammoth;
 *   XLSX  → xlsx (все листы, построчно);
 *   TXT/CSV → прямое чтение;
 *   архивы и картинки — НЕ разбираем: честно возвращаем причину.
 *
 * Результат пишется в `email_attachments.ai_extracted_text`, чтобы
 * повторно не парсить (и чтобы Мимир читал тем же запросом).
 */
const fs = require('fs');
const path = require('path');

const MAX_CHARS = 400000; // защита от гигантских выгрузок

function extOf(name, mt) {
  const e = path.extname(String(name || '')).toLowerCase();
  if (e) return e;
  const m = String(mt || '').toLowerCase();
  if (m.includes('pdf')) return '.pdf';
  if (m.includes('word')) return '.docx';
  if (m.includes('sheet') || m.includes('excel')) return '.xlsx';
  if (m.includes('text')) return '.txt';
  return '';
}

/**
 * Извлечь текст из одного файла.
 * @returns {Promise<{ok:boolean, text:string, kind:string, error:string|null}>}
 */
async function extractFile(filePath, name, mime) {
  const ext = extOf(name, mime);
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, text: '', kind: ext, error: 'файл не найден на диске' };
  }
  if (/^\.(zip|rar|7z|gz|tar)$/.test(ext)) {
    return { ok: false, text: '', kind: ext, error: 'архив — распакуйте и приложите файлы по отдельности' };
  }
  if (/^\.(png|jpe?g|gif|bmp|webp|tiff?)$/.test(ext)) {
    return { ok: false, text: '', kind: ext, error: 'картинка без текстового слоя — приложите PDF или документ' };
  }

  try {
    if (ext === '.pdf') {
      // 1) Текстовый слой — быстро и точно.
      let txt = '';
      try {
        const pdfParse = require('pdf-parse');
        const d = await pdfParse(fs.readFileSync(filePath));
        txt = String(d.text || '').trim();
      } catch (_) { txt = ''; }

      // 2) Скан без слоя → OCR.
      if (txt.length < 40) {
        try {
          const ocr = require('./pdf-ocr');
          if (ocr && typeof ocr.ocrPdfPath === 'function') {
            // Сигнатура: ocrPdfPath(pdfPath, originalName, opts) — второй
            // аргумент обязателен, иначе падает на path.basename(undefined).
            const r = await ocr.ocrPdfPath(filePath, name || path.basename(filePath), {});
            txt = String((r && (r.text || r.ocr_text)) || '').trim();
          }
        } catch (_) { /* OCR может быть недоступен */ }
      }
      if (!txt) return { ok: false, text: '', kind: ext, error: 'PDF без текстового слоя и OCR не дал текста' };
      return { ok: true, text: txt.slice(0, MAX_CHARS), kind: ext, error: null };
    }

    if (ext === '.docx' || ext === '.doc') {
      const mammoth = require('mammoth');
      const r = await mammoth.extractRawText({ path: filePath });
      const txt = String((r && r.value) || '').trim();
      if (!txt) return { ok: false, text: '', kind: ext, error: 'Word без текста (только картинки)' };
      return { ok: true, text: txt.slice(0, MAX_CHARS), kind: ext, error: null };
    }

    if (ext === '.xlsx' || ext === '.xls' || ext === '.xlsm') {
      const XLSX = require('xlsx');
      const wb = XLSX.readFile(filePath, { cellDates: true });
      const parts = [];
      for (const sn of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false, defval: '' });
        const body = rows
          .map((r) => (Array.isArray(r) ? r.map((c) => String(c == null ? '' : c).trim()).join(' | ') : ''))
          .filter((l) => l.replace(/[|\s]/g, '').length > 0)
          .join('\n');
        if (body) parts.push('### Лист: ' + sn + '\n' + body);
      }
      const txt = parts.join('\n\n').trim();
      if (!txt) return { ok: false, text: '', kind: ext, error: 'Excel без данных' };
      return { ok: true, text: txt.slice(0, MAX_CHARS), kind: ext, error: null };
    }

    // ── Текстовые форматы, которые РП реально присылает (этап 11) ───────
    // Было только txt/csv/tsv/rtf. На проде проверка этапа 11 показала:
    // `.json`, `.md`, `.html` не читаются — «тип файла не поддерживается»,
    // хотя это обычный UTF-8 текст. РП присылает README.md, выгрузку
    // data.json или сохранённую страницу .html — и агент отвечал, что
    // прочитать не может. Это тот же класс, что «не вижу документа»:
    // данные есть, инструмент отказывает.
    //
    // `.xml` и `.log` — тоже текст; добавляем вместе, чтобы список не
    // пришлось расширять по одному формату за раз.
    if (/^\.(txt|csv|tsv|rtf|json|jsonl|md|markdown|html|htm|xml|log|yml|yaml)$/.test(ext)) {
      const txt = fs.readFileSync(filePath, 'utf8').trim();
      if (!txt) return { ok: false, text: '', kind: ext, error: 'пустой текстовый файл' };
      // HTML: убираем теги, иначе модель читает разметку вместо содержания.
      const plain = /^\.(html|htm)$/.test(ext)
        ? txt.replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
        : txt;
      return { ok: true, text: plain.slice(0, MAX_CHARS), kind: ext, error: null };
    }

    return { ok: false, text: '', kind: ext || '?', error: 'тип файла не поддерживается: ' + (ext || 'без расширения') };
  } catch (e) {
    return { ok: false, text: '', kind: ext, error: e.message };
  }
}

/**
 * Пройти по вложениям заявки и заполнить текст.
 * @param {object} db
 * @param {number[]} preTenderIds
 * @returns {Promise<{done:number, failed:number, details:object[]}>}
 */
function absUploadPath(filePath) {
  let fp = String(filePath || '');
  if (fp && !path.isAbsolute(fp)) {
    fp = path.join(process.env.APP_ROOT || '/var/www/asgard-crm', fp);
  }
  return fp;
}

/**
 * Распаковать ZIP/RAR/7Z и склеить текст внутренних файлов.
 * Без этого Мимир на заявках с «Комплект документов.7z» всегда видел
 * «Документов нет» — архив лежал на диске, текст не доставали.
 */
async function extractArchiveText(filePath, name) {
  const archiveExtractor = require('./archiveExtractor');
  const os = require('os');
  const fsx = require('fs');
  const tmpDir = path.join(os.tmpdir(), 'asgard-att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  fsx.mkdirSync(tmpDir, { recursive: true });
  try {
    const extracted = await archiveExtractor.extractArchive(filePath, name || path.basename(filePath), tmpDir, { recursive: true });
    if (!extracted || !extracted.ok || !Array.isArray(extracted.files)) {
      const errMsg = (extracted && extracted.error && extracted.error.message) || 'не удалось распаковать архив';
      return { ok: false, text: '', kind: '.7z', error: errMsg };
    }
    const parts = [];
    let used = 0;
    for (const f of extracted.files) {
      if (f.isJunk) continue;
      const innerName = f.relPath || f.name || path.basename(f.absPath || '');
      const innerAbs = f.absPath || path.join(tmpDir, innerName);
      if (!innerAbs || !fsx.existsSync(innerAbs)) continue;
      if (fsx.statSync(innerAbs).isDirectory()) continue;
      const innerExt = path.extname(innerName).toLowerCase();
      if (/^\.(zip|rar|7z|gz|tar)$/.test(innerExt)) continue;
      if (/^\.(png|jpe?g|gif|bmp|webp|tiff?)$/.test(innerExt)) continue;
      const res = await extractFile(innerAbs, innerName, null);
      if (!res.ok || !res.text || res.text.length < 20) continue;
      const room = MAX_CHARS - used;
      if (room < 200) break;
      const block = '[' + innerName + ']\n' + res.text.slice(0, Math.min(res.text.length, room - innerName.length - 4));
      parts.push(block);
      used += block.length + 2;
    }
    const txt = parts.join('\n\n---\n\n').trim();
    if (!txt) {
      return { ok: false, text: '', kind: path.extname(name || '').toLowerCase() || '.7z', error: 'в архиве нет текстовых документов' };
    }
    return { ok: true, text: txt.slice(0, MAX_CHARS), kind: path.extname(name || '').toLowerCase() || '.7z', error: null, files: parts.length };
  } catch (e) {
    return { ok: false, text: '', kind: '.7z', error: e.message };
  } finally {
    try { require('fs').rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function extractForPreTenders(db, preTenderIds) {
  const ids = (preTenderIds || []).map(Number).filter(Boolean);
  if (!ids.length) return { done: 0, failed: 0, details: [] };

  const rows = (await db.query(
    `SELECT a.id, a.filename, a.mime_type, a.file_path, p.id AS pre_id
       FROM email_attachments a
       JOIN pre_tender_requests p ON p.email_id = a.email_id
      WHERE p.id = ANY($1::int[])
        AND (a.ai_extracted_text IS NULL OR length(trim(a.ai_extracted_text)) < 20)
      ORDER BY a.id`, [ids]
  )).rows;

  let done = 0; let failed = 0; const details = [];
  for (const r of rows) {
    const fp = absUploadPath(r.file_path);
    const ext = extOf(r.filename, r.mime_type);
    let res;
    if (/^\.(zip|rar|7z|gz|tar)$/.test(ext)) {
      res = await extractArchiveText(fp, r.filename);
    } else {
      res = await extractFile(fp, r.filename, r.mime_type);
    }
    if (res.ok) {
      await db.query('UPDATE email_attachments SET ai_extracted_text=$1 WHERE id=$2', [res.text, r.id]);
      done += 1;
      details.push({
        id: r.id, pre: r.pre_id, name: r.filename, ok: true,
        chars: res.text.length, files: res.files || null
      });
    } else {
      failed += 1;
      details.push({ id: r.id, pre: r.pre_id, name: r.filename, ok: false, error: res.error });
    }
  }
  return { done, failed, details };
}

module.exports = { extractFile, extractForPreTenders, extractArchiveText };
