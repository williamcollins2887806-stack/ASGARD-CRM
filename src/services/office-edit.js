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

/**
 * Правка `.xlsx`: замена значения в ячейке (по адресу или по тексту).
 *
 * `exceljs` перечитывает и записывает книгу целиком, но сохраняет стили,
 * формулы, объединённые ячейки и ширины — проверяется в тестах.
 *
 * @param {string} abs
 * @param {{cell?:string, find?:string, replace?:string, sheet?:string}} args
 * @returns {Promise<{ok:true, count:number, what:string, backup:string}|{ok:false, error:string}>}
 */
async function editXlsx(abs, args) {
  const a = args || {};
  let ExcelJS;
  try { ExcelJS = require('exceljs'); } catch (_) {
    return { ok: false, error: 'нет библиотеки exceljs — правка xlsx недоступна' };
  }

  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.readFile(abs); } catch (e) {
    return { ok: false, error: 'файл не прочитан: ' + String(e.message || '').slice(0, 120) };
  }

  const sheet = a.sheet
    ? (wb.getWorksheet(String(a.sheet)) || wb.worksheets[0])
    : wb.worksheets[0];
  if (!sheet) return { ok: false, error: 'в книге нет листов' };

  // 1) Замена по адресу ячейки — точно и предсказуемо.
  if (a.cell) {
    const addr = String(a.cell).toUpperCase().trim();
    const c = sheet.getCell(addr);
    if (c == null) return { ok: false, error: 'ячейки ' + addr + ' нет на листе' };
    const old = c.value;
    c.value = String(a.replace == null ? '' : a.replace);
    const backup = abs + '.bak';
    try { await fsp.copyFile(abs, backup); } catch (_) { /* нет бэкапа — не блокер */ }
    try { await wb.xlsx.writeFile(abs); } catch (e) {
      return { ok: false, error: 'файл не записан: ' + String(e.message || '').slice(0, 120) };
    }
    return {
      ok: true,
      count: 1,
      what: 'ячейка ' + addr + ': «' + String(old == null ? '' : old).slice(0, 60)
        + '» → «' + String(a.replace == null ? '' : a.replace).slice(0, 60) + '»',
      backup: path.basename(backup)
    };
  }

  // 2) Замена по тексту — ищем во всех ячейках листа.
  const find = String(a.find == null ? '' : a.find);
  if (!find) return { ok: false, error: 'нужен cell (адрес) или find (текст для поиска)' };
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
      cell.value = s.split(find).join(repl);
      count += 1;
    });
  });

  if (!count) {
    const visible = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const s = String(cell.value == null ? '' : cell.value).trim();
        if (s) visible.push(cell.address + '=' + s.slice(0, 20));
      });
    });
    return {
      ok: false,
      error: 'текст не найден: «' + find.slice(0, 60) + '». В листе: '
        + visible.slice(0, 15).join(' | ')
    };
  }

  const backup = abs + '.bak';
  try { await fsp.copyFile(abs, backup); } catch (_) { /* не блокер */ }
  try { await wb.xlsx.writeFile(abs); } catch (e) {
    return { ok: false, error: 'файл не записан: ' + String(e.message || '').slice(0, 120) };
  }

  return {
    ok: true,
    count,
    what: 'заменено ячеек: ' + count + ' (' + hits.slice(0, 8).join(', ') + ')',
    backup: path.basename(backup)
  };
}

module.exports = { editDocx, editXlsx, replaceInDocxXml, xmlEscape, xmlUnescape };
