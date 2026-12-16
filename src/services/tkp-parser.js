'use strict';

/**
 * ASGARD CRM — TKP Parser
 *
 * Принимает буфер загруженного файла (PDF / DOCX / XLSX / XLS / JPG / PNG / WEBP)
 * и возвращает структурированные данные ТКП для предзаполнения формы.
 *
 * Пайплайн:
 *   1. Извлечь текст: pdf-parse / mammoth / exceljs / прямое чтение / OCR
 *   2. Прогнать текст через AI-провайдер с промптом "распарси ТКП → JSON"
 *   3. Вернуть { ok, text_extracted, parsed, confidence, warnings, ai_diagnostics }
 */

const path = require('path');
const os   = require('os');
const fs   = require('fs');
const aiProvider = require('./ai-provider');

const SUPPORTED_TEXT  = new Set(['.pdf', '.doc', '.docx', '.xlsx', '.xls', '.txt', '.csv', '.rtf']);
const SUPPORTED_IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff']);

// Лимит для РАЗБОРА готового КП моделью: ответ короткий, длинный вход не нужен.
const MAX_TEXT_CHARS = 100000;

// Лимит для ИЗВЛЕЧЕНИЯ текста документов тендера (анализ).
//
// Ведомость на 673 строки в OCR даёт >100 000 символов, и текст обрезался на
// поз. 353 — модель физически не видела половину объёма (тендер 2138,
// найдено 10.11.2026). Анализ при этом готов принять до 400 000 символов
// (mimir-tender-stages-ai.docsToText), а OCR-воркер хранит до 500 000.
// Режем по самому щедрому из потребителей, иначе теряем данные на входе.
const MAX_EXTRACT_CHARS = 500000;

const PARSE_SYSTEM = 'Ты — парсер коммерческих предложений. Извлекаешь данные из текста КП и возвращаешь СТРОГО валидный JSON без markdown-блоков и без пояснений.';

const PARSE_PROMPT = `Тебе дан текст коммерческого предложения (ТКП / КП). Извлеки данные в JSON.
Если поле отсутствует — оставь null. Не выдумывай.

Схема ответа (только JSON, без markdown):
{
  "subject": "Тема/название КП",
  "customer_name": "ООО ...",
  "customer_inn": "10 или 12 цифр или null",
  "customer_address": "... или null",
  "contact_person": "ФИО или null",
  "contact_phone": "телефон или null",
  "contact_email": "email или null",
  "work_description": "Краткое описание работ (1-3 предложения) или null",
  "items": [{"name":"...","unit":"усл.","qty":1,"price":280000,"total":280000}],
  "subtotal": 0,
  "vat_pct": 20,
  "vat_sum": 0,
  "total_sum": 0,
  "deadline": "срок выполнения текстом или null",
  "validity_days": 30,
  "payment_terms": "условия оплаты или null",
  "notes": "примечания или null"
}

ТЕКСТ ТКП:
`;

const REFINE_PROMPT_EXTRA = `

РЕЖИМ УТОЧНЯЮЩЕГО РАСПОЗНАВАНИЯ:
Текст получен повторным OCR (возможно с повышенным DPI). Будь особенно внимателен к:
- ИНН (ровно 10 или 12 цифр), названиям организаций, адресам
- суммам, НДС, таблицам позиций
- срокам и условиям оплаты
Не выдумывай поля, которых нет в тексте.
`;

const CONFIDENCE_FIELDS = [
  'subject', 'customer_name', 'customer_inn',
  'items', 'total_sum', 'deadline', 'payment_terms', 'work_description'
];

function _truthy(v) {
  if (v === true || v === 1) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

/**
 * Извлечь текст из буфера по типу файла.
 * @param {Buffer} buf
 * @param {string} originalName
 * @param {{ forceOcr?: boolean, mode?: string }} opts
 * @returns {{ text: string, usedOcr: boolean, ocrDiagnostics?: object }}
 */
/**
 * Старый Word .doc (OLE2) через LibreOffice.
 *
 * mammoth понимает только .docx, а .doc — это OLE-контейнер. Раньше такие
 * файлы давали 0 символов: ТЗ АО «АЗП» на 5,8 МБ не читалось вообще.
 * Конвертируем сначала в docx (mammoth даёт чистый текст), затем в txt.
 */
async function _docViaLibreOffice(buf, originalName) {
  const os = require('os');
  const lo = require('./libreoffice');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-'));
  try {
    const src = path.join(tmpDir, 'in.doc');
    fs.writeFileSync(src, buf);

    const bin = lo.findBinarySync();
    if (!bin) return '';

    const profile = path.join(tmpDir, 'prof');
    fs.mkdirSync(profile, { recursive: true });
    const base = lo.baseArgs(profile);

    // 1) txt:Text — самый простой и надёжный путь для .doc.
    // Безопасный запуск: уникальный профиль + зачистка потомков (28–29.11.2026).
    const rTxt = lo.runSofficeSync(bin, base.concat(['--convert-to', 'txt:Text', '--outdir', tmpDir, src]),
      { timeoutMs: 90000, sweepMarker: profile });
    if (rTxt.status === 0) {
      const txt = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.txt'));
      if (txt) {
        const text = String(fs.readFileSync(path.join(tmpDir, txt), 'utf8') || '')
          .replace(/^\uFEFF/, '').trim();
        if (text.length >= 20) return text.slice(0, MAX_EXTRACT_CHARS);
      }
    }

    // 2) docx + mammoth — если txt-фильтр недоступен.
    const rDocx = lo.runSofficeSync(bin, base.concat(['--convert-to', 'docx', '--outdir', tmpDir, src]),
      { timeoutMs: 90000, sweepMarker: profile });
    if (rDocx.status === 0) {
      const docx = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.docx'));
      if (docx) {
        try {
          const mammoth = require('mammoth');
          const m = await mammoth.extractRawText({ buffer: fs.readFileSync(path.join(tmpDir, docx)) });
          const text = String((m && m.value) || '').trim();
          if (text.length >= 20) return text.slice(0, MAX_EXTRACT_CHARS);
        } catch (_) { /* пробуем следующий бинарь */ }
      }
    }
    return '';
  } catch (_) {
    return '';
  } finally {
    lo.sweepByMarker(path.join(tmpDir, 'prof'));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * Старый .xls через LibreOffice → CSV → текст.
 *
 * ExcelJS читает только .xlsx (это zip с XML), а .xls — это OLE-контейнер,
 * на котором он падает. Раньше такие документы загружались с 0 символов,
 * и анализ не видел объёмов. LibreOffice конвертирует .xls в CSV.
 */
function _xlsViaLibreOffice(buf, originalName) {
  const os = require('os');
  const lo = require('./libreoffice');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xls-'));
  try {
    const src = path.join(tmpDir, 'in' + (path.extname(originalName || '') || '.xls'));
    fs.writeFileSync(src, buf);

    const bin = lo.findBinarySync();
    if (!bin) return '';
    const profile = path.join(tmpDir, 'prof');
    fs.mkdirSync(profile, { recursive: true });
    // Безопасный запуск: уникальный профиль + зачистка потомков (28–29.11.2026).
    const r = lo.runSofficeSync(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', 'csv:Text - txt - csv (StarCalc)',
      '--outdir', tmpDir, src
    ], { timeoutMs: 90000, sweepMarker: profile });
    if (r.error || r.status !== 0) return '';
    const csv = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.csv'));
    if (!csv) return '';
    const text = String(fs.readFileSync(path.join(tmpDir, csv), 'utf8') || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .slice(0, MAX_EXTRACT_CHARS);
    return text.trim().length >= 20 ? text : '';
  } catch (_) {
    return '';
  } finally {
    lo.sweepByMarker(path.join(tmpDir, 'prof'));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function _extractText(buf, originalName, opts = {}) {  const ext = path.extname(originalName || '').toLowerCase();
  const forceOcr = !!opts.forceOcr;
  const refine = (opts.mode || 'initial') === 'refine';

  if (ext === '.pdf') {
    if (!forceOcr) {
      try {
        const pdfParse = require('pdf-parse');
        const data = await pdfParse(buf);
        const text = (data.text || '').trim();
        if (text.length >= 200) return { text, usedOcr: false };
      } catch (_) {}
    }

    const pdfOcr = require('./pdf-ocr');
    const tmpPath = path.join(os.tmpdir(), `tkp_parse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.pdf`);
    try {
      fs.writeFileSync(tmpPath, buf);
      const ocrOpts = refine
        ? { dpi: 200, retryEmptyDpi: 250 }
        : { dpi: 100, retryEmptyDpi: 0, noFallback: true };
      const ocrResult = await pdfOcr.ocrPdfPath(tmpPath, originalName, ocrOpts);
      const text = typeof ocrResult === 'string' ? ocrResult : (ocrResult.text || '');
      const ocrDiagnostics = typeof ocrResult === 'object' ? ocrResult.diagnostics : undefined;
      return { text, usedOcr: true, ocrDiagnostics };
    } finally {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  }

  if (ext === '.doc') {
    // Старый Word (OLE2, сигнатура D0CF11E0). mammoth его не читает,
    // ExcelJS не при чём. Без этой ветки документ давал 0 символов
    // (проверено на ТЗ АО «АЗП», 5,8 МБ → 4177 символов через LibreOffice).
    const viaLo = await _docViaLibreOffice(buf, originalName);
    if (viaLo && viaLo.length >= 20) return { text: viaLo, usedOcr: false };
    return { text: '', usedOcr: false };
  }

  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ buffer: buf });
    return { text: result.value || '', usedOcr: false };
  }

  if (ext === '.xlsx' || ext === '.xls') {
    // Сначала пробуем ExcelJS: он понимает .xlsx, но НЕ старый OLE .xls.
    // ВАЖНО: ExcelJS падает на файлах с картинками ("Cannot read properties
    // of undefined (reading 'anchors')") и на OLE .xls ("Can't find end of
    // central directory"). Оба случая теперь уходят в xlsx-библиотеку
    // и LibreOffice вместо тихого провала в 0 символов.
    try {
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      let text = '';
      wb.eachSheet((sheet) => {
        if (text.length >= MAX_EXTRACT_CHARS) return;
        text += `\n=== ${sheet.name} ===\n`;
        // ── Обход существующих строк, а не объявленного диапазона ────────
        // ExcelJS отдаёт rowCount = 1048576, если в файле объявлен весь
        // диапазон (лист «Форма 2» при 44 заполненных строках). Но
        // `eachRow` итерирует ТОЛЬКО существующие строки: замер на таком
        // файле — 44 итерации за 34 мс против 117 мс при обходе по номеру.
        // Поэтому обходим eachRow: это и есть определение «по факту», без
        // порогов и знания конкретной формы.
        sheet.eachRow((row) => {
          if (text.length >= MAX_EXTRACT_CHARS) return;
          // ── ПОЗИЦИИ, А НЕ ОЧЕРЕДЬ ЗНАЧЕНИЙ ──────────────────────────────
          // Раньше здесь стояло row.eachCell({ includeEmpty: false }) и
          // значения падали в массив подряд. Пустая ячейка в середине строки
          // исчезала, и все следующие значения съезжали влево: в ведомости
          // 2138 «Период» (апрель/декабрь) попадал под колонку «Осадок_т».
          // Ниже парсер сопоставляет значения с шапкой по НОМЕРУ колонки,
          // поэтому пропуск пустой ячейки ломал маппинг всей строки.
          //
          // Теперь пишем значение на его реальную позицию: row.getCell(i).
          // Для огромных «широких» таблиц с редкими данными ставим потолок,
          // чтобы не раздувать строку пустыми разделителями.
          const width = Math.max(
            Number(row.cellCount) || 0,
            Number(row.values && row.values.length ? row.values.length - 1 : 0)
          );
          if (width <= 0) return;
          // Ширина — по факту: cellCount даёт последнюю заполненную колонку
          // этой строки. Потолок не нужен: даже на «широких» листах
          // объявление ref («WWB30») не значит, что ячеек столько —
          // на замере реальная ширина была 10–66 при объявленных 16148.
          const w = width;
          const cells = new Array(w).fill('');
          let any = false;
          for (let ci = 1; ci <= w; ci += 1) {
            const cell = row.getCell(ci);
            const v = cell ? cell.value : null;
            if (v == null) continue;
            let s = '';
            // ── Rich text (дефект 18.11.2026, тендер 2170) ────────────────
            // ExcelJS отдаёт ячейку с форматированием как `{ richText: [{text}] }`.
            // Ветки ниже читали только `text`/`result`/`error`, поэтому такая
            // ячейка давала пустую строку и ВЫБРАСЫВАЛАСЬ. На 2170 это была
            // колонка «Наименование» в ведомостях дефектов: название работы
            // «Песко/дробеструйная очистка наружных поверхностей… S 2½»
            // не попало в `documents.ocr_text` вовсе, и Мимир разбирал
            // документ без единого слова о методе работ.
            if (typeof v === 'object' && Array.isArray(v.richText)) {
              s = v.richText.map((r) => (r && r.text != null ? String(r.text) : '')).join('');
            } else if (typeof v === 'object' && v.text) s = String(v.text);
            else if (typeof v === 'object' && v.result != null) s = String(v.result);
            else if (typeof v === 'object' && v.error) s = String(v.error);
            else if (typeof v !== 'object') s = String(v);
            // ── Два значения в одной ячейке (дефект 18.11.2026, тендер 2170) ─
            // Раньше все переводы строк внутри ячейки заменялись ПРОБЕЛОМ:
            //   «20\n1342,25» → «20 1342,25» → 201342,25 при разборе
            //   «ШТУКА\nМЕТР КВАДРАТНЫЙ» → «ШТУКА МЕТР КВАДРАТНЫЙ»
            // Объём склеивался с числом аппаратов, единица не распознавалась.
            //
            // Заменяем на « ⏎ » — разделитель виден и Excel-структуре
            // (`splitMultiValue` делит по нему), и любому, кто читает текст.
            s = s.replace(/[\r\n]+/g, ' \u23CE ').trim();
            if (!s) continue;
            cells[ci - 1] = s;
            any = true;
          }
          if (!any) return;
          // Обрезаем хвостовые пустые ячейки: они не несут данных и только
          // удлиняют строку.
          let last = cells.length - 1;
          while (last >= 0 && !cells[last]) last -= 1;
          if (last < 0) return;
          text += cells.slice(0, last + 1).join(' | ') + '\n';
        });
      });
      if (String(text).trim().length >= 20) {
        // ── Структура и на пути ExcelJS ─────────────────────────────────
        // Раньше здесь стоял ранний return { text, usedOcr: false } БЕЗ
        // structure, и до запасного SheetJS-пути (который структуру строит)
        // дело не доходило. Из-за этого `table_positions` = 0, а анализ
        // получал текст без разметки колонок — период и геометрия терялись.
        // Пересобираем ту же книгу через xlsx только ради сетки: текст уже
        // готов, а структура нужна отдельно.
        let structure = null;
        let positions = 0;
        let perSheet = null;
        let tableSource = null;
        try {
          const XLSX = require('xlsx');
          const wbx = XLSX.read(buf, { type: 'buffer', cellDates: false, cellText: true });
          const excelStructure = require('./excel-structure');
          const parsed = excelStructure.parseWorkbook(XLSX, wbx);
          if (parsed && parsed.stats && parsed.stats.positions > 0) {
            structure = parsed;
            positions = parsed.stats.positions;
            perSheet = parsed.stats.per_sheet || null;
            tableSource = parsed.stats.source || 'grid';
          }
        } catch (_) { /* структура необязательна: текст уже есть */ }
        return {
          text, usedOcr: false, structure,
          table_positions: positions,
          table_per_sheet: perSheet,
          table_source: tableSource
        };
      }
    } catch (_) { /* падение ExcelJS — идём дальше, не сдаёмся */ }

    // Запасной путь 1: SheetJS (xlsx) — читает и .xlsx, и старый .xls,
    // и не спотыкается на картинках.
    try {
      const XLSX = require('xlsx');
      const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellText: true });
      let text = '';
      for (const name of wb.SheetNames) {
        if (text.length >= MAX_EXTRACT_CHARS) break;
        const sheet = wb.Sheets[name];
        if (!sheet) continue;
        text += `\n=== ${name} ===\n`;
        // ── ПОЗИЦИИ, А НЕ CSV ─────────────────────────────────────────────
        // sheet_to_csv СХЛОПЫВАЕТ пустые ячейки: в ведомости 2138 в строке
        // данных оставалось 22 значения против 34 колонок в шапке, и все
        // значения после первой пустой съезжали влево — «Период» попадал
        // под «Осадок_т». Здесь берём сетку с defval:'' и пишем каждое
        // значение на его место, пустые ячейки остаются разделителями.
        let aoa = [];
        try {
          // ── Реальная граница листа, а не объявленный диапазон ──────────
          // Файлы заказчиков объявляют весь диапазон строк: на листе
          // «Форма 2» стоит ref=A1:J1048576 — миллион строк, а данных 58.
          // sheet_to_json честно обходит миллион: 4.8 с на одном листе,
          // а на нескольких файлах извлечение уходило в минуты и выглядело
          // как зависание OCR.
          //
          // Границу берём из САМИХ ДАННЫХ: ключи листа (`A1`, `B2`, …) есть
          // только у реально существующих ячеек. Это определение по факту,
          // без порогов и без знания конкретной формы: подходит любому
          // файлу, где объявленный диапазон больше заполненного.
          const ref = sheet && sheet['!ref'] ? String(sheet['!ref']) : '';
          const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref);
          let limited = sheet;
          if (m) {
            const declaredRows = Number(m[4]) - Number(m[2]) + 1;
            let lastDataRow = 0;
            for (const key of Object.keys(sheet)) {
              if (key[0] === '!') continue;
              const rm = /^[A-Z]+(\d+)$/.exec(key);
              if (rm) {
                const n = Number(rm[1]);
                if (n > lastDataRow) lastDataRow = n;
              }
            }
            // Сужаем ТОЛЬКО когда данных меньше объявленного — иначе не
            // трогаем лист вовсе: пустых ключей у заполненного листа нет,
            // и лишняя правка ref ничего не даёт.
            if (lastDataRow > 0 && lastDataRow < declaredRows) {
              limited = Object.assign({}, sheet, {
                '!ref': m[1] + m[2] + ':' + m[3] + lastDataRow
              });
            }
          }
          aoa = XLSX.utils.sheet_to_json(limited, {
            header: 1, blankrows: false, defval: '', raw: false
          });
        } catch (_) { aoa = []; }
        if (Array.isArray(aoa) && aoa.length) {
          // Ширина — по факту: sheet_to_json отдаёт ровно те колонки, что
          // есть в строке. Потолок не нужен (объявленная ширина листа не
          // равна реальной: на замере 16148 объявленных против 20 реальных).
          for (const row of aoa) {
            if (text.length >= MAX_EXTRACT_CHARS) break;
            if (!Array.isArray(row) || !row.length) continue;
            const w = row.length;
            let last = -1;
            const cells = new Array(w);
            for (let i = 0; i < w; i += 1) {
              const v = row[i];
              const s = v == null ? '' : String(v).replace(/[\r\n]+/g, ' ').trim();
              cells[i] = s;
              if (s) last = i;
            }
            if (last < 0) continue;
            const line = cells.slice(0, last + 1).map((s) => s || '').join(' | ');
            text += line.slice(0, MAX_EXTRACT_CHARS - text.length) + '\n';
          }
        } else {
          // Совсем нестандартный лист — только тогда CSV.
          const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
          text += String(csv || '').slice(0, MAX_EXTRACT_CHARS - text.length);
        }
      }
      // Структурный разбор: колонки определяются по заголовкам, а не по индексу.
      // CSV-склейка теряет «где объём, где цех, где период» — здесь это
      // восстанавливается и добавляется к тексту отдельным блоком.
      let structure = null;
      try {
        const excelStructure = require('./excel-structure');
        const parsed = excelStructure.parseWorkbook(XLSX, wb);
        if (parsed && parsed.stats && parsed.stats.positions > 0) {
          structure = parsed;
          const block = excelStructure.toPromptText(parsed);
          if (block) {
            text += '\n\n' + block;
          }
        }
      } catch (_) { /* структурный разбор необязателен */ }
      if (String(text).trim().length >= 20) {
        return { text, usedOcr: false, structure };
      }
    } catch (_) { /* нет SheetJS или файл битый */ }

    // Запасной путь 2: старый .xls (OLE) через LibreOffice.
    const viaLo = _xlsViaLibreOffice(buf, originalName);
    if (viaLo && viaLo.length >= 20) return { text: viaLo, usedOcr: false };

    return { text: '', usedOcr: false };
  }

  if (ext === '.rtf') {
    // Дефект 06.11.2026 (тендер 2158): .rtf читался как обычный текст, и в БД
    // легло 100 тыс. символов сырой разметки (11 538 команд, 0 слов).
    // Теперь распаковываем по-настоящему.
    const { rtfToText } = require('./rtf-text');
    const text = String(rtfToText(buf) || '').trim();
    return { text, usedOcr: false };
  }

  if (ext === '.txt' || ext === '.csv') {
    return { text: buf.toString('utf-8'), usedOcr: false };
  }

  if (SUPPORTED_IMAGE.has(ext)) {
    const pdfOcr = require('./pdf-ocr');
    // mime резолвит pdf-ocr по sniff/расширению (TIFF→PNG внутри)
    const text = await pdfOcr.ocrImageBuffer(buf, null, originalName);
    return { text, usedOcr: true };
  }

  throw new Error('Неподдерживаемый тип файла: ' + ext);
}

/**
 * Парсит буфер загруженного ТКП.
 *
 * @param {{ buf: Buffer, originalName: string, mime?: string, force_ocr?: boolean|string, mode?: string }} opts
 */
async function parseTkpBuffer({ buf, originalName, mime, force_ocr, mode }) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (!SUPPORTED_TEXT.has(ext) && !SUPPORTED_IMAGE.has(ext)) {
    throw new Error('Неподдерживаемый тип файла: ' + (ext || 'без расширения'));
  }

  const forceOcr = _truthy(force_ocr);
  const parseMode = (mode === 'refine') ? 'refine' : 'initial';
  const warnings = [];

  let textResult;
  try {
    textResult = await _extractText(buf, originalName, { forceOcr, mode: parseMode });
  } catch (err) {
    return {
      ok: false,
      reason: 'extract_failed',
      text_extracted: '',
      parsed: null,
      confidence: 0,
      warnings: [err.message],
      ai_diagnostics: { error: 'extract_failed', message: err.message, mode: parseMode, force_ocr: forceOcr }
    };
  }

  const text = textResult.text || '';
  if (text.length < 50) {
    return {
      ok: false,
      reason: 'too_short',
      text_extracted: text,
      parsed: null,
      confidence: 0,
      warnings: ['Извлечено слишком мало текста (<50 символов). Попробуйте повторное сканирование.'],
      ai_diagnostics: {
        reason: 'too_short',
        used_ocr: textResult.usedOcr,
        mode: parseMode,
        force_ocr: forceOcr,
        ocr: textResult.ocrDiagnostics || null
      }
    };
  }

  const trimmed = text.substring(0, MAX_TEXT_CHARS);
  if (textResult.usedOcr && textResult.ocrDiagnostics && textResult.ocrDiagnostics.empty_pages > 0) {
    warnings.push('Часть страниц распознана слабо — можно запустить уточняющее сканирование.');
  }

  const prompt = PARSE_PROMPT + (parseMode === 'refine' ? REFINE_PROMPT_EXTRA : '') + trimmed;

  const ai = await aiProvider.complete({
    system: PARSE_SYSTEM,
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 4000,
    temperature: 0.1
  });

  let parsed = null;
  try {
    let s = (ai.text || '').trim();
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.substring(a, b + 1);
    parsed = JSON.parse(s);
  } catch (e) {
    return {
      ok: false,
      reason: 'json_parse_failed',
      text_extracted: trimmed,
      parsed: null,
      confidence: 0,
      warnings: ['AI вернул невалидный JSON. Попробуйте повторное сканирование.'],
      ai_diagnostics: {
        error: 'json_parse_failed',
        raw: (ai.text || '').substring(0, 500),
        mode: parseMode,
        force_ocr: forceOcr,
        used_ocr: textResult.usedOcr,
        ocr: textResult.ocrDiagnostics || null
      }
    };
  }

  let filled = 0;
  for (const k of CONFIDENCE_FIELDS) {
    const v = parsed[k];
    if (v !== null && v !== undefined && v !== '' &&
        !(Array.isArray(v) && v.length === 0) &&
        v !== 0) {
      filled++;
    }
  }
  const confidence = filled / CONFIDENCE_FIELDS.length;
  if (confidence < 0.4) {
    warnings.push('Низкая уверенность распознавания — проверьте поля вручную или пересканируйте.');
  }

  return {
    ok: true,
    reason: null,
    text_extracted: trimmed,
    parsed,
    confidence,
    warnings,
    ai_diagnostics: {
      model: ai.model,
      tokens: ai.usage,
      used_ocr: textResult.usedOcr,
      mode: parseMode,
      force_ocr: forceOcr,
      file: { name: originalName, mime, size: buf.length },
      ocr: textResult.ocrDiagnostics || null
    }
  };
}

/**
 * Только извлечение текста (без AI-парсинга ТКП). Для ТЗ / архивов в Quick.
 * PDF: текстовый слой → иначе быстрый batched OCR (dpi 90, без повторных ретраев).
 */
async function extractTextOnly({ buf, originalName, force_ocr, allowOcr }) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (!SUPPORTED_TEXT.has(ext) && !SUPPORTED_IMAGE.has(ext)) {
    return { text: '', usedOcr: false, unsupported: true, ext };
  }
  const canOcr = allowOcr !== false;
  try {    if (ext === '.pdf') {
      if (!force_ocr) {
        try {
          const pdfParse = require('pdf-parse');
          const data = await pdfParse(buf);
          const text = String(data.text || '').trim();
          if (text.length >= 200) {
            return { text: text.substring(0, MAX_EXTRACT_CHARS), usedOcr: false, unsupported: false, ext };
          }
        } catch (_) { /* fallthrough */ }
      }
      if (!canOcr) {
        return { text: '', usedOcr: false, unsupported: false, ext, skippedOcr: true };
      }
      const pdfOcr = require('./pdf-ocr');
      const tmpPath = path.join(os.tmpdir(), `tkpq_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.pdf`);
      try {
        fs.writeFileSync(tmpPath, buf);
        // Быстрый профиль: один проход, батчи страниц, без DPI-retry и без same-model fallback
        const ocrResult = await pdfOcr.ocrPdfPath(tmpPath, originalName, {
          dpi: 90,
          batchSize: 6,
          concurrency: 4,
          noFallback: true,
          retryEmptyDpi: 0,
          maxPages: 80
        });
        const text = typeof ocrResult === 'string' ? ocrResult : (ocrResult.text || '');
        return {
          text: String(text).substring(0, MAX_EXTRACT_CHARS),
          usedOcr: true,
          unsupported: false,
          ext,
          diagnostics: typeof ocrResult === 'object' ? ocrResult.diagnostics : undefined
        };
      } finally {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }

    if (SUPPORTED_IMAGE.has(ext)) {
      if (!canOcr) return { text: '', usedOcr: false, unsupported: false, ext, skippedOcr: true };
      const r = await _extractText(buf, originalName, { forceOcr: true });
      return {
        text: String(r.text || '').substring(0, MAX_EXTRACT_CHARS),
        usedOcr: !!r.usedOcr,
        unsupported: false,
        ext
      };
    }

    // docx/xlsx/txt — без OCR
    const r = await _extractText(buf, originalName, { forceOcr: false });

    // Структурный счёт позиций: по сетке ячеек, а не по склеенному тексту.
    // Текстовые эвристики не работают (13 проходов верификатора): форматы
    // ведомостей бесконечны, а сетка ячеек структуру сохраняет. Считаем
    // ЗДЕСЬ, пока буфер и структура под рукой.
    let table_positions = 0;
    let table_per_sheet = [];
    let table_source = 'none';
    try {
      const rowCount = require('./table-row-count');
      const counted = await rowCount.countPositionsFromBuffer({ buf, originalName });
      table_positions = counted.positions || 0;
      table_per_sheet = counted.perSheet || [];
      table_source = counted.source || 'none';
    } catch (_) {
      // Не смогли посчитать структуру — работаем без порога.
    }

    return {
      text: String(r.text || '').substring(0, MAX_EXTRACT_CHARS),
      usedOcr: false,
      unsupported: false,
      ext,
      // Число позиций, посчитанное по структуре файла. 0 = не посчитали
      // (не табличный формат или ошибка) — тогда анализ идёт без порога.
      table_positions,
      table_per_sheet,
      table_source,
      // Структурный разбор (колонки по заголовкам): позиции, зоны, периоды.
      // Нужен, чтобы периоды из документа стали графиком заездов, а не
      // гадались по остаткам текста.
      structure: r.structure || null
    };
  } catch (e) {
    return { text: '', usedOcr: false, unsupported: false, error: e.message, ext };
  }
}

module.exports = { parseTkpBuffer, extractTextOnly };