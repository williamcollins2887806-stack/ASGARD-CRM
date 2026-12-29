'use strict';
/**
 * Правка офисных файлов (docx, xlsx) по просьбе РП.
 *
 * ── Почему отдельный модуль ──────────────────────────────────────────────
 * `edit_agent_file` умел только текст: на `.docx`/`.xlsx` он отвечал
 * «бинарный файл, пересоздайте сами». Для РП это не помощь: он прислал
 * документ заказчика и просит поправить формулировку, а не переписать
 * файл с нуля (стили, таблицы, колонтитулы потеряются).
 *
 * ── Почему не LibreOffice ────────────────────────────────────────────────
 * LibreOffice на проде умеет docx (проверено: `odt→docx ok`), но у него
 * нет операции «замени строку в документе»: он конвертирует форматы целиком.
 * Для замены текста достаточно распаковать ZIP и поправить XML — это то,
 * что и так делает `docxtemplater` в письмах и отчётах.
 *
 * ── Что важно сохранить ──────────────────────────────────────────────────
 * Стили, таблицы, колонтитулы, картинки. Поэтому:
 *   • не пересобираем документ, а правим `word/document.xml`;
 *   • не трогаем атрибуты и теги, только текст внутри `<w:t>`;
 *   • если фраза разорвана на несколько прогонов (`<w:r>`), склеиваем
 *     текст абзаца, меняем и раскладываем обратно;
 *   • перед записью — копия `.bak`, чтобы правка была обратима.
 *
 * @module office-edit
 */

const fsp = require('fs').promises;
const path = require('path');

/** Экранирование для XML-текста. */
function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function xmlUnescape(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Заменить текст в XML абзаца, сохранив разметку прогонов.
 *
 * ── Почему не простая замена по всему XML ────────────────────────────────
 * Word режет фразу на прогоны как ему удобно: «настоящая заявка» может
 * лежать как `<w:t>настоящая </w:t></w:r><w:r><w:t>заявка</w:t>`. Замена
 * по сырому XML такую фразу не найдёт, и РП получит «не найдено» на текст,
 * который глазами видит.
 *
 * Поэтому работаем по абзацам (`<w:p>`): собираем их видимый текст,
 * находим фразу, и если она разорвана — кладём результат в первый прогон,
 * остальные в этом месте очищаем. Стили абзаца и первого прогона остаются.
 *
 * @param {string} xml — содержимое word/document.xml
 * @param {string} find — что искать (видимый текст)
 * @param {string} replace — на что менять
 * @param {boolean} all — заменить все вхождения
 * @returns {{xml:string, count:number, samples:string[]}}
 */
function replaceInDocxXml(xml, find, replace, all) {
  const FIND = String(find);
  const REPL = String(replace == null ? '' : replace);
  if (!FIND) return { xml, count: 0, samples: [] };

  let count = 0;
  const samples = [];

  // Абзац может содержать вложенные `<w:p>` (таблицы), поэтому берём
  // нежадные совпадения и правим каждый независимо.
  const out = String(xml).replace(/<w:p\b[\s\S]*?<\/w:p>/g, (para) => {
    if (count > 0 && all !== true) return para;   // уже заменили одно

    // Все текстовые узлы абзаца по порядку.
    const nodes = [];
    const re = /<w:t\b([^>]*)>([\s\S]*?)<\/w:t>/g;
    let m;
    while ((m = re.exec(para)) !== null) {
      nodes.push({
        full: m[0],
        attrs: m[1],
        text: xmlUnescape(m[2]),
        start: m.index,
        end: m.index + m[0].length
      });
    }
    if (!nodes.length) return para;

    const plain = nodes.map((n) => n.text).join('');
    if (plain.indexOf(FIND) < 0) return para;

    // Где именно внутри склеенного текста — и в каком узле.
    const hitAt = plain.indexOf(FIND);
    let acc = 0;
    let startNode = -1;
    let startOffset = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const len = nodes[i].text.length;
      if (startNode < 0 && hitAt < acc + len) {
        startNode = i;
        startOffset = hitAt - acc;
      }
      acc += len;
    }
    if (startNode < 0) return para;

    const hitEnd = hitAt + FIND.length;
    let acc2 = 0;
    let endNode = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      const len = nodes[i].text.length;
      if (hitEnd <= acc2 + len) { endNode = i; break; }
      acc2 += len;
    }
    if (endNode < 0) endNode = nodes.length - 1;

    samples.push(plain.slice(Math.max(0, hitAt - 30), hitAt + FIND.length + 30));

    // Первый узел получает «до + замена + после» (если фраза в одном узле).
    const first = nodes[startNode];
    const before = first.text.slice(0, startOffset);
    let after = '';
    if (startNode === endNode) {
      after = first.text.slice(startOffset + FIND.length);
    } else {
      const last = nodes[endNode];
      const consumedBefore = nodes
        .slice(0, endNode)
        .reduce((s, n) => s + n.text.length, 0);
      const offsetInLast = hitEnd - consumedBefore;
      after = last.text.slice(Math.max(0, offsetInLast));
    }
    const newFirst = before + REPL + after;

    // Собираем абзац заново: правим только затронутые узлы.
    let res = '';
    let cursor = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      res += para.slice(cursor, n.start);
      if (i === startNode) {
        res += '<w:t' + n.attrs + '>' + xmlEscape(newFirst) + '</w:t>';
      } else if (i > startNode && i <= endNode) {
        // Внутри фразы — пусто: текст уже перенесён в первый узел.
        res += '<w:t' + n.attrs + '></w:t>';
      } else {
        res += n.full;
      }
      cursor = n.end;
    }
    res += para.slice(cursor);

    count += 1;
    return res;
  });

  return { xml: out, count, samples };
}

/**
 * Правка `.docx`: замена фразы и/или дописывание абзаца.
 *
 * @param {string} abs — абсолютный путь
 * @param {{find?:string, replace?:string, append?:string, all?:boolean}} args
 * @returns {Promise<{ok:true, count:number, what:string, backup:string, samples:string[]}
 *                  |{ok:false, error:string}>}
 */
async function editDocx(abs, args) {
  const a = args || {};
  let PizZip;
  try { PizZip = require('pizzip'); } catch (_) {
    return { ok: false, error: 'нет библиотеки pizzip — правка docx недоступна' };
  }

  let buf;
  try { buf = await fsp.readFile(abs); } catch (e) {
    return { ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) };
  }

  let zip;
  try { zip = new PizZip(buf); } catch (_) {
    return { ok: false, error: 'это не docx (архив не открылся)' };
  }
  const docXml = zip.file('word/document.xml');
  if (!docXml) return { ok: false, error: 'в файле нет word/document.xml — это не docx' };

  let xml = docXml.asText();
  const parts = [];
  let total = 0;
  let samples = [];

  if (a.find != null && String(a.find) !== '') {
    const r = replaceInDocxXml(xml, String(a.find), a.replace, a.all === true);
    if (!r.count) {
      // ── Не нашли — покажем, что есть ─────────────────────────────────
      // «Не найдено» без контекста бесполезно: РП видит фразу глазами, а
      // инструмент её не нашёл из-за другого регистра или неразрывного
      // пробела. Даём видимый текст документа, чтобы сверить.
      const visible = xml
        .replace(/<\/w:p>/g, '\n')
        .replace(/<[^>]+>/g, '')
        .split('\n')
        .map((s) => xmlUnescape(s).trim())
        .filter(Boolean)
        .slice(0, 15)
        .join(' | ');
      return {
        ok: false,
        error: 'фраза не найдена: «' + String(a.find).slice(0, 80) + '». '
          + 'В документе есть: ' + visible.slice(0, 400)
      };
    }
    xml = r.xml;
    total += r.count;
    samples = r.samples;
    parts.push('заменено: ' + r.count);
  }

  if (a.append != null && String(a.append) !== '') {
    // Дописываем новый абзац в конец тела.
    const para = '<w:p><w:r><w:t xml:space="preserve">'
      + xmlEscape(String(a.append)) + '</w:t></w:r></w:p>';
    if (/<w:body>([\s\S]*)<\/w:body>/.test(xml)) {
      xml = xml.replace(/<\/w:body>/, para + '</w:body>');
    } else {
      xml = xml.replace(/<\/w:document>/, para + '</w:document>');
    }
    total += 1;
    parts.push('дописан абзац');
  }

  if (!parts.length) {
    return { ok: false, error: 'нужен find+replace (замена) или append (дописать)' };
  }

  // Копия до правки: без неё бинарная правка необратима.
  const backup = abs + '.bak';
  let backupRel = path.basename(backup);
  try { await fsp.writeFile(backup, buf); } catch (_) { backupRel = ''; }

  zip.file('word/document.xml', xml);
  let outBuf;
  try {
    outBuf = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  } catch (e) {
    return { ok: false, error: 'docx не собрался: ' + String(e.message || '').slice(0, 120) };
  }

  // ── Самопроверка: файл обязан открываться как ZIP и содержать XML ──
  try {
    const check = new PizZip(outBuf);
    if (!check.file('word/document.xml')) throw new Error('нет document.xml');
  } catch (e) {
    return { ok: false, error: 'после правки docx повреждён: ' + String(e.message || '').slice(0, 100) };
  }

  try { await fsp.writeFile(abs, outBuf); } catch (e) {
    return { ok: false, error: 'файл не записан: ' + String(e.message || '').slice(0, 120) };
  }

  return {
    ok: true,
    count: total,
    what: parts.join(', '),
    backup: backupRel,
    samples: samples.slice(0, 3)
  };
}

/** Плоский текст значения ячейки (для сообщений и сравнения). */
function xlsxCellText(v) {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.richText && Array.isArray(v.richText)) return v.richText.map((x) => x.text || '').join('');
    if (v.formula || v.sharedFormula) return '=' + String(v.formula || v.sharedFormula);
    if (v.result != null) return xlsxCellText(v.result);
    if (v.text != null) return String(v.text);
    if (v instanceof Date) return fmtDateRu(v);
    if (v.error) return String(v.error);
  }
  if (v instanceof Date) return fmtDateRu(v);
  return String(v);
}

function fmtDateRu(d) {
  try {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    return dd + '.' + mm + '.' + d.getUTCFullYear();
  } catch (_) { return String(d); }
}

/**
 * Значение для записи в ячейку по аргументу модели:
 * число → число, строка «=…» → формула, null/'' → очистка, прочее → строка.
 */
function xlsxWriteValue(v) {
  if (v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v;
  const s = String(v);
  if (s === '') return null;
  if (s.charAt(0) === '=') return { formula: s.slice(1) };
  // Числовая строка «250» — оставляем строкой: РП мог прислать артикул/код.
  return s;
}

/** 'A1:C3' → {c1,r1,c2,r2} (1-based). Возвращает null при неверном адресе. */
function parseXlsxRange(range) {
  const m = /^([A-Za-z]{1,3})(\d{1,7})(?::([A-Za-z]{1,3})(\d{1,7}))?$/.exec(String(range || '').trim());
  if (!m) return null;
  const col = (s) => {
    let n = 0;
    for (const ch of String(s).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
  };
  const c1 = col(m[1]); const r1 = Number(m[2]);
  const c2 = m[3] ? col(m[3]) : c1; const r2 = m[4] ? Number(m[4]) : r1;
  if (c1 < 1 || r1 < 1 || c2 < c1 || r2 < r1) return null;
  return { c1, r1, c2, r2 };
}

/** Лист по имени/индексу; при неверном имени — честный отказ со списком. */
function pickXlsxSheet(wb, spec) {
  if (spec == null || spec === '') {
    const s = wb.worksheets[0];
    return s ? { sheet: s } : { error: 'в книге нет листов' };
  }
  const names = wb.worksheets.map((s) => s.name);
  const asNum = Number(spec);
  if (Number.isInteger(asNum) && asNum >= 0 && asNum < wb.worksheets.length) {
    return { sheet: wb.worksheets[asNum] };
  }
  const byName = wb.getWorksheet(String(spec));
  if (byName) return { sheet: byName };
  return { error: 'листа «' + String(spec).slice(0, 40) + '» нет. Листы: ' + names.join(', ') };
}

/**
 * Правка `.xlsx`: одна ячейка (`cell`+`replace`), несколько ячеек (`cells`),
 * диапазон (`range`+`values`) или замена по тексту (`find`+`replace`).
 *
 * `exceljs` перечитывает и записывает книгу целиком, но сохраняет стили,
 * формулы, объединённые ячейки и ширины — проверяется в тестах.
 * `.xlsm` не правим: ExcelJS не сохраняет vbaProject.bin (макросы теряются).
 *
 * @param {string} abs
 * @param {{cell?:string, replace?:any, cells?:Array<{cell:string,value:any}>,
 *          range?:string, values?:any[][], find?:string, sheet?:string|number}} args
 * @returns {Promise<{ok:true, count:number, what:string, backup:string,
 *          changed:Array<{sheet:string,cell:string,old:string,new:string}>,
 *          sheets:string[]}|{ok:false, error:string}>}
 */
async function editXlsx(abs, args) {
  const a = args || {};
  const ext = path.extname(String(abs || '')).toLowerCase();
  if (ext === '.xlsm') {
    return { ok: false, error: 'книга .xlsm содержит макросы — при правке они потеряются. Сохраните её как .xlsx и повторите' };
  }
  if (ext === '.xls') {
    return { ok: false, error: 'формат .xls не поддерживается — сохраните книгу как .xlsx и повторите' };
  }
  let ExcelJS;
  try { ExcelJS = require('exceljs'); } catch (_) {
    return { ok: false, error: 'нет библиотеки exceljs — правка xlsx недоступна' };
  }

  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.readFile(abs); } catch (e) {
    return { ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) };
  }

  const picked = pickXlsxSheet(wb, a.sheet);
  if (picked.error) return { ok: false, error: picked.error };
  const sheet = picked.sheet;
  const sheets = wb.worksheets.map((s) => s.name);
  const changed = [];
  const backup = abs + '.bak';
  let backupDone = false;
  const doBackup = async () => {
    if (backupDone) return;
    backupDone = true;
    try { await fsp.copyFile(abs, backup); } catch (_) { /* нет бэкапа — не блокер */ }
  };
  const writeBook = async () => {
    try { await wb.xlsx.writeFile(abs); return null; }
    catch (e) { return 'файл не записан: ' + String(e.message || '').slice(0, 120); }
  };

  // 1) Несколько ячеек: cells=[{cell:'B5', value:250}, {cell:'C5', value:'=B5*2'}].
  if (Array.isArray(a.cells) && a.cells.length) {
    const bad = [];
    for (const item of a.cells) {
      const addr = String((item && item.cell) || '').toUpperCase().trim();
      if (!parseXlsxRange(addr)) { bad.push(String((item && item.cell) || '?')); continue; }
      const c = sheet.getCell(addr);
      const old = xlsxCellText(c.value);
      c.value = xlsxWriteValue(item.value);
      changed.push({ sheet: sheet.name, cell: addr, old: old.slice(0, 80), new: xlsxCellText(c.value).slice(0, 80) });
    }
    if (bad.length) return { ok: false, error: 'некорректные адреса ячеек: ' + bad.slice(0, 5).join(', ') };
    await doBackup();
    const werr = await writeBook();
    if (werr) return { ok: false, error: werr };
    return {
      ok: true,
      count: changed.length,
      what: 'изменено ячеек: ' + changed.length + ' (' + changed.slice(0, 8).map((x) => x.cell).join(', ') + ')',
      backup: path.basename(backup),
      changed: changed.slice(0, 50),
      sheets
    };
  }

  // 2) Диапазон: range='A1:C3' + values=[[...],[...],[...]].
  if (a.range || Array.isArray(a.values)) {
    const rng = parseXlsxRange(a.range);
    if (!rng) return { ok: false, error: 'некорректный range (нужно вида A1:C3): ' + String(a.range || '').slice(0, 40) };
    const values = Array.isArray(a.values) ? a.values : null;
    if (!values) return { ok: false, error: 'нужен values — массив строк/массивов для диапазона ' + String(a.range) };
    const rows = rng.r2 - rng.r1 + 1;
    const cols = rng.c2 - rng.c1 + 1;
    if (values.length !== rows) {
      return { ok: false, error: 'range и values не совпадают по размеру: в range ' + rows + ' строк, в values ' + values.length };
    }
    const matrix = values.map((r) => (Array.isArray(r) ? r : [r]));
    if (matrix.some((r) => r.length !== cols)) {
      return { ok: false, error: 'range и values не совпадают по размеру: в range ' + cols + ' колонок' };
    }
    for (let i = 0; i < rows; i += 1) {
      for (let j = 0; j < cols; j += 1) {
        const addr = sheet.getCell(rng.r1 + i, rng.c1 + j).address;
        const c = sheet.getCell(addr);
        const old = xlsxCellText(c.value);
        c.value = xlsxWriteValue(matrix[i][j]);
        changed.push({ sheet: sheet.name, cell: addr, old: old.slice(0, 80), new: xlsxCellText(c.value).slice(0, 80) });
      }
    }
    await doBackup();
    const werr = await writeBook();
    if (werr) return { ok: false, error: werr };
    return {
      ok: true,
      count: changed.length,
      what: 'записано ячеек: ' + changed.length + ' (диапазон ' + String(a.range).toUpperCase() + ')',
      backup: path.basename(backup),
      changed: changed.slice(0, 50),
      sheets
    };
  }

  // 3) Одна ячейка по адресу — точно и предсказуемо.
  if (a.cell) {
    const addr = String(a.cell).toUpperCase().trim();
    if (!parseXlsxRange(addr)) return { ok: false, error: 'некорректный адрес ячейки: ' + addr.slice(0, 40) };
    const c = sheet.getCell(addr);
    const old = xlsxCellText(c.value);
    c.value = xlsxWriteValue(a.replace);
    changed.push({ sheet: sheet.name, cell: addr, old: old.slice(0, 80), new: xlsxCellText(c.value).slice(0, 80) });
    await doBackup();
    const werr = await writeBook();
    if (werr) return { ok: false, error: werr };
    return {
      ok: true,
      count: 1,
      what: 'ячейка ' + addr + ': «' + old.slice(0, 60) + '» → «' + xlsxCellText(c.value).slice(0, 60) + '»',
      backup: path.basename(backup),
      changed: changed.slice(0, 50),
      sheets
    };
  }

  // 4) Замена по тексту — ищем во всех ячейках листа.
  const find = String(a.find == null ? '' : a.find);
  if (!find) return { ok: false, error: 'нужен cell (адрес), cells, range+values или find (текст для поиска)' };
  const repl = String(a.replace == null ? '' : a.replace);

  let count = 0;
  const hits = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const v = cell.value;
      const s = typeof v === 'object' && v !== null && v.richText
        ? v.richText.map((x) => x.text).join('')
        : String(v == null ? '' : v);
      if (s.indexOf(find) < 0) return;
      const addr = cell.address || (String(rowNumber) + ':' + String(colNumber));
      hits.push(addr);
      const next = s.split(find).join(repl);
      cell.value = next;
      changed.push({ sheet: sheet.name, cell: addr, old: s.slice(0, 80), new: next.slice(0, 80) });
      count += 1;
    });
  });

  if (!count) {
    const visible = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const s = xlsxCellText(cell.value).trim();
        if (s) visible.push(cell.address + '=' + s.slice(0, 20));
      });
    });
    return {
      ok: false,
      error: 'текст не найден: «' + find.slice(0, 60) + '». В листе: '
        + visible.slice(0, 15).join(' | ')
    };
  }

  await doBackup();
  const werr = await writeBook();
  if (werr) return { ok: false, error: werr };

  return {
    ok: true,
    count,
    what: 'заменено ячеек: ' + count + ' (' + hits.slice(0, 8).join(', ') + ')',
    backup: path.basename(backup),
    changed: changed.slice(0, 50),
    sheets
  };
}

/**
 * Прочитать `.xlsx` с АДРЕСАМИ ячеек (27.12.2026).
 *
 * Зачем: `read_file` отдавал xlsx плоским текстом без `A1`/`B2`, и модель не
 * могла сказать, куда писать в `edit_agent_file(cells/range)`. Теперь —
 * значения с адресами, формулы как `=…`, даты `dd.mm.yyyy`, лимит строк.
 *
 * @param {string} abs
 * @param {{sheet?:string|number, range?:string, limit?:number}} args
 * @returns {Promise<{ok:true, sheets:string[], sheet:string, cells:Array, text:string,
 *          rows_total:number, truncated:boolean}|{ok:false, error:string}>}
 */
async function readXlsx(abs, args) {
  const a = args || {};
  const ext = path.extname(String(abs || '')).toLowerCase();
  if (ext === '.xlsm') {
    return { ok: false, error: 'книга .xlsm содержит макросы — читать её можно только после сохранения как .xlsx' };
  }
  if (ext === '.xls') return { ok: false, error: 'формат .xls не поддерживается — сохраните книгу как .xlsx' };
  let ExcelJS;
  try { ExcelJS = require('exceljs'); } catch (_) {
    return { ok: false, error: 'нет библиотеки exceljs — чтение xlsx недоступно' };
  }
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.readFile(abs); } catch (e) {
    return { ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) };
  }
  const picked = pickXlsxSheet(wb, a.sheet);
  if (picked.error) return { ok: false, error: picked.error };
  const sheet = picked.sheet;
  const sheets = wb.worksheets.map((s) => ({ name: s.name, rows: s.rowCount, cols: s.columnCount }));
  const limit = Math.min(Math.max(Number(a.limit) > 0 ? Number(a.limit) : 200, 1), 500);
  let rng = null;
  if (a.range) {
    rng = parseXlsxRange(a.range);
    if (!rng) return { ok: false, error: 'некорректный range (нужно вида A1:D50): ' + String(a.range).slice(0, 40) };
  }
  const maxRow = rng ? Math.min(rng.r2, rng.r1 + limit - 1) : Math.min(sheet.rowCount || 0, limit);
  const r1 = rng ? rng.r1 : 1;
  const c1 = rng ? rng.c1 : 1;
  const c2 = rng ? rng.c2 : Math.min(sheet.columnCount || 0, 200);
  const cells = [];
  const lines = [];
  for (let r = r1; r <= maxRow; r += 1) {
    const rowParts = [];
    for (let c = c1; c <= c2; c += 1) {
      const cell = sheet.getCell(r, c);
      const v = cell.value;
      const txt = xlsxCellText(v);
      if (txt === '') continue;
      let type = 'string';
      let formula = null;
      if (v && typeof v === 'object' && (v.formula || v.sharedFormula)) {
        type = 'formula'; formula = '=' + String(v.formula || v.sharedFormula);
      } else if (typeof v === 'number') type = 'number';
      else if (v instanceof Date) type = 'date';
      else if (typeof v === 'boolean') type = 'boolean';
      cells.push({ sheet: sheet.name, cell: cell.address, value: txt.slice(0, 300), type, formula });
      // В тексте формулы без двойного «=»: D2=B2*C2.
      rowParts.push(cell.address + '=' + (formula ? formula.slice(1) : txt).slice(0, 60));
    }
    if (rowParts.length) lines.push(rowParts.join(' | '));
  }
  const rows_total = rng ? (rng.r2 - rng.r1 + 1) : (sheet.rowCount || 0);
  const truncated = maxRow < (rng ? rng.r2 : (sheet.rowCount || 0));
  const header = 'Лист «' + sheet.name + '» (листов в книге: ' + sheets.length
    + ': ' + sheets.map((s) => s.name).join(', ') + '). Показаны строки ' + r1 + '–' + maxRow
    + (truncated ? ' из ' + rows_total + ' (передай range или limit, чтобы увидеть дальше)' : '');
  return {
    ok: true,
    sheets: sheets.map((s) => s.name),
    sheet: sheet.name,
    cells,
    rows_total,
    truncated,
    text: header + '\n' + lines.join('\n')
  };
}

module.exports = { editDocx, editXlsx, readXlsx, parseXlsxRange, replaceInDocxXml, xmlEscape, xmlUnescape };
