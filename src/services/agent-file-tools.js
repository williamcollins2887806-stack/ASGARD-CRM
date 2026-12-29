'use strict';
/**
 * Файловые инструменты агента (этап 0л, 23.11.2026).
 *
 * ── Что это ──────────────────────────────────────────────────────────────
 * Аналоги инструментов Cursor для сервера СРМ: `list_dir`, `glob`, `grep`,
 * `read_agent_file`, `write_agent_file`, `edit_agent_file`,
 * `delete_agent_file`, `move_agent_file`, `attach_agent_file`.
 *
 * ── Почему отдельный модуль ──────────────────────────────────────────────
 * `mimir-agent-tools.js` — 8000 строк. Ещё девять инструментов с файловой
 * логикой (создание xlsx со стилями, docx, pdf) утяжелили бы его так, что
 * правка любого инструмента требовала бы держать в голове весь файл.
 *
 * ── Безопасность ─────────────────────────────────────────────────────────
 * Все пути проходят через `agent-files.safePath` — она не пускает за пределы
 * `agent_files/{uid}`, блокирует `../`, абсолютные пути, симлинки наружу и
 * файлы-секреты. Здесь ДОПОЛНИТЕЛЬНЫХ проверок пути писать нельзя: две
 * реализации защиты всегда расходятся, и дыра появляется в той, что слабее.
 */

const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const af = require('./agent-files');

/** Человеческий размер. */
function sizeRu(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' Б';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ';
  return (n / 1048576).toFixed(1) + ' МБ';
}

/** Дата в коротком виде. */
function dateRu(d) {
  try {
    const dt = new Date(d);
    if (!Number.isFinite(dt.getTime())) return '';
    return dt.toISOString().slice(0, 16).replace('T', ' ');
  } catch (_) { return ''; }
}

/**
 * `list_dir` — что лежит в папке агента.
 * @param {number} uid
 * @param {{path?:string}} args
 */
async function listDir(uid, args) {
  const a = args || {};
  const rel = String(a.path || '').trim();
  const safe = await af.safePath(uid, rel, { allowRoot: true });
  if (!safe.ok) return 'не удалось: ' + safe.error;

  let entries = [];
  try {
    entries = await fsp.readdir(safe.abs, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') {
      return 'папка «' + (rel || 'корень') + '» пуста или не создана. '
        + 'Файлов ещё нет — создайте через write_agent_file.';
    }
    return 'не удалось: ' + e.message;
  }

  // Корзину показываем отдельной строкой, но внутрь не пускаем без явного пути.
  const dirs = [];
  const files = [];
  for (const e of entries) {
    if (e.name === af.TRASH_DIR) continue;
    const full = path.join(safe.abs, e.name);
    let size = 0;
    let mtime = null;
    try {
      const st = await fsp.stat(full);
      size = st.size;
      mtime = st.mtime;
    } catch (_) { /* не смогли — покажем без размера */ }
    const row = { name: e.name, size, mtime, dir: e.isDirectory() };
    (e.isDirectory() ? dirs : files).push(row);
  }

  if (!dirs.length && !files.length) {
    return 'папка «' + (rel || 'корень') + '» пуста. Создайте файл через write_agent_file.';
  }

  const out = [];
  out.push('Папка «' + (rel || 'корень') + '» — папок ' + dirs.length
    + ', файлов ' + files.length + ':');
  for (const d of dirs) out.push('  [папка] ' + d.name + (rel ? '' : '/'));
  for (const f of files) {
    out.push('  ' + f.name + ' — ' + sizeRu(f.size)
      + (f.mtime ? ' · ' + dateRu(f.mtime) : ''));
  }
  out.push('');
  out.push('Прочитать: read_agent_file(path). Приложить к карточке: attach_agent_file(path, tender_id).');
  return out.join('\n');
}

/**
 * `glob` — найти файлы по маске.
 *
 * Реализация без внешних зависимостей: `**` = любая глубина, `*` = в пределах
 * сегмента, `?` = один символ. Обход ограничен 2000 файлов — на больших
 * папках иначе один запрос подвесит сервер.
 */
async function globFiles(uid, args) {
  const a = args || {};
  const pattern = String(a.pattern || '').trim();
  if (!pattern) return 'не удалось: нужна маска (pattern), например «*.xlsx» или «**/*.docx»';

  const rootSafe = await af.safePath(uid, String(a.path || ''), { allowRoot: true });
  if (!rootSafe.ok) return 'не удалось: ' + rootSafe.error;

  // Маску тоже проверяем на выход из песочницы.
  if (pattern.indexOf('..') >= 0) {
    return 'не удалось: маска не должна содержать «..» — выход за рабочую папку запрещён';
  }

  const toRe = (p) => {
    let re = '';
    for (let i = 0; i < p.length; i += 1) {
      const ch = p[i];
      if (ch === '*') {
        if (p[i + 1] === '*') {
          // `**/` — любая глубина, включая ноль сегментов
          re += (p[i + 2] === '/' ? '(?:.*/)?' : '.*');
          i += (p[i + 2] === '/' ? 2 : 1);
        } else re += '[^/]*';
      } else if (ch === '?') re += '[^/]';
      else if ('\\^$.|+()[]{}'.indexOf(ch) >= 0) re += '\\' + ch;
      else re += ch;
    }
    return new RegExp('^' + re + '$', 'i');
  };
  const re = toRe(pattern.replace(/\\/g, '/'));

  const hits = [];
  const LIMIT = 2000;
  const walk = async (dir, prefix) => {
    if (hits.length >= LIMIT) return;
    let list = [];
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      if (hits.length >= LIMIT) return;
      if (e.name === af.TRASH_DIR) continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      if (e.isDirectory()) { await walk(path.join(dir, e.name), rel); continue; }
      if (!re.test(rel)) continue;
      let size = 0;
      try { size = (await fsp.stat(path.join(dir, e.name))).size; } catch (_) {}
      hits.push({ rel, size });
    }
  };
  await walk(rootSafe.abs, '');

  if (!hits.length) {
    return 'По маске «' + pattern + '» ничего не найдено в рабочей папке. '
      + 'Посмотреть, что есть: list_dir().';
  }
  const out = ['Найдено ' + hits.length + (hits.length >= LIMIT ? ' (показаны первые ' + LIMIT + ')' : '') + ':'];
  for (const h of hits.slice(0, 200)) out.push('  ' + h.rel + ' — ' + sizeRu(h.size));
  if (hits.length > 200) out.push('  …и ещё ' + (hits.length - 200));
  return out.join('\n');
}

/**
 * `grep` — поиск текста в файлах рабочей папки.
 *
 * Только текстовые расширения: бинарники (xlsx/docx/pdf) — это ZIP, в них
 * поиск по байтам даёт мусор. Для них — `read_agent_file` с разбором.
 */
async function grepFiles(uid, args) {
  const a = args || {};
  const pattern = String(a.pattern || '').trim();
  if (!pattern) return 'не удалось: нужен текст для поиска (pattern)';
  if (pattern.length > 200) return 'не удалось: слишком длинный запрос поиска';

  const TEXT_EXT = ['.txt', '.csv', '.md', '.json', '.html', '.xml', '.log', '.svg'];
  const rootSafe = await af.safePath(uid, String(a.path || ''), { allowRoot: true });
  if (!rootSafe.ok) return 'не удалось: ' + rootSafe.error;

  let re = null;
  try { re = new RegExp(pattern, 'i'); } catch (_) {
    // Не регулярка — ищем как строку.
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }

  const hits = [];
  const LIMIT = 300;
  const walk = async (dir, prefix) => {
    if (hits.length >= LIMIT) return;
    let list = [];
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      if (hits.length >= LIMIT) return;
      if (e.name === af.TRASH_DIR) continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      if (e.isDirectory()) { await walk(path.join(dir, e.name), rel); continue; }
      const ext = path.extname(e.name).toLowerCase();
      if (TEXT_EXT.indexOf(ext) < 0) continue;
      const full = path.join(dir, e.name);
      let text = '';
      try {
        const st = await fsp.stat(full);
        if (st.size > 5 * 1024 * 1024) continue; // 5 МБ — не текст
        text = await fsp.readFile(full, 'utf8');
      } catch (_) { continue; }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (hits.length >= LIMIT) break;
        if (!re.test(lines[i])) continue;
        hits.push({ rel, line: i + 1, text: lines[i].trim().slice(0, 160) });
      }
    }
  };
  await walk(rootSafe.abs, '');

  if (!hits.length) {
    return 'Вхождений «' + pattern + '» не найдено. '
      + 'Поиск идёт только по текстовым файлам (txt, csv, md, json, html, xml, log, svg) — '
      + 'xlsx и docx так не ищутся, их надо читать через read_agent_file.';
  }
  const out = ['Найдено ' + hits.length + ' совпадений в ' + new Set(hits.map((h) => h.rel)).size + ' файлах:'];
  for (const h of hits.slice(0, 100)) out.push('  ' + h.rel + ':' + h.line + ' — ' + h.text);
  if (hits.length > 100) out.push('  …и ещё ' + (hits.length - 100));
  return out.join('\n');
}

/** Читать файл. Для бинарных форматов текст не извлекается — говорим честно. */
async function readAgentFile(uid, args) {
  const a = args || {};
  const rel = String(a.path || '').trim();
  if (!rel) return 'не удалось: нужен путь файла (path)';

  const safe = await af.safePath(uid, rel, { mustExist: true });
  if (!safe.ok) return 'не удалось: ' + safe.error;

  const st = await fsp.stat(safe.abs).catch(() => null);
  if (!st) return 'не удалось: файла «' + rel + '» нет в рабочей папке';
  if (st.isDirectory()) return 'это папка, а не файл — смотрите list_dir(path="' + rel + '")';

  const ext = path.extname(rel).toLowerCase();
  // xlsx читаем с адресами ячеек (27.12.2026): плоский текст не давал модели
  // увидеть A1/B2, и она не могла потом править через edit_agent_file(cells/range).
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') {
    const office = require('./office-edit');
    const r = await office.readXlsx(safe.abs, {
      sheet: a.sheet, range: a.range, limit: a.limit || 200
    });
    if (!r.ok) return 'не удалось: ' + r.error;
    return JSON.stringify({
      name: rel,
      size: st.size,
      kind: 'xlsx',
      sheet: r.sheet,
      sheets: r.sheets,
      rows_total: r.rows_total,
      truncated: r.truncated,
      cells: r.cells.slice(0, 200),
      text: r.text.slice(0, 30000)
    });
  }
  const BINARY = ['.docx', '.pdf', '.png', '.jpg', '.jpeg', '.zip'];
  if (BINARY.indexOf(ext) >= 0) {
    return 'Файл «' + rel + '» — бинарный (' + ext + ', ' + sizeRu(st.size) + '). '
      + 'Текстом его не прочитать. Он создан и лежит в рабочей папке; '
      + 'приложите к карточке через attach_agent_file, чтобы РП открыл его в интерфейсе.';
  }

  let text = '';
  try { text = await fsp.readFile(safe.abs, 'utf8'); } catch (e) {
    return 'не удалось прочитать: ' + e.message;
  }

  // Лимит строк и символов: файл на 10 МБ не должен съесть контекст модели.
  const wantLines = Number(a.lines) > 0 ? Number(a.lines) : 0;
  const lines = text.split('\n');
  const cap = wantLines || 400;
  const shown = lines.slice(0, cap);
  const truncated = lines.length > shown.length;

  return JSON.stringify({
    name: rel,
    size: st.size,
    lines_total: lines.length,
    lines_shown: shown.length,
    truncated,
    text: shown.join('\n').slice(0, 30000) + (truncated
      ? '\n…(показаны первые ' + shown.length + ' из ' + lines.length + ' строк; '
        + 'передайте lines=N, чтобы взять больше)'
      : '')
  });
}

/**
 * Создать файл. Форматы: txt/csv/md/json/html/xml — текстом как есть;
 * xlsx/docx — через генераторы проекта, чтобы стили и формулы были настоящими.
 */
/**
 * Если модель забыла path (дефект Денис #2218 / run 237) — взять имя
 * из name/filename/file или собрать из содержимого. Без выдуманных путей
 * в чужие папки: только basename + безопасное расширение.
 */
function resolveWritePath(a) {
  let rel = String(a.path || a.name || a.filename || a.file || '').trim();
  if (!rel) {
    if (Array.isArray(a.rows) && a.rows.length) rel = 'таблица.xlsx';
    else if (a.content != null && String(a.content).trim()) rel = 'заметка.txt';
    else return '';
  }
  // Убрать directory traversal из «забытого» имени: только файл в корне юзера
  // или относительный безопасный путь без ..
  rel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel.includes('..')) rel = rel.split('/').filter((p) => p && p !== '..').join('/');
  if (!path.extname(rel)) {
    if (Array.isArray(a.rows) && a.rows.length) rel += '.xlsx';
    else if (/\n{2,}|^#\s/m.test(String(a.content || ''))) rel += '.docx';
    else rel += '.txt';
  }
  return rel;
}

async function writeAgentFile(uid, args) {
  const a = args || {};
  const rel = resolveWritePath(a);
  if (!rel) {
    return 'не удалось: нужен путь файла (path), например «отчёт.xlsx». '
      + 'Можно также передать name/filename вместе с content или rows.';
  }

  if (!af.isWritableExt(rel)) {
    return 'не удалось: формат файла не поддерживается для создания. Разрешены: '
      + af.WRITABLE_EXT.join(', ') + '. Исполняемые файлы и скрипты не создаются.';
  }

  const base = await af.ensureUserDir(uid);
  const safe = await af.safePath(uid, rel);
  if (!safe.ok) return 'не удалось: ' + safe.error;
  if (safe.abs === base) return 'не удалось: путь указывает на корень папки, а не на файл';

  // Лимит числа файлов: без него папка пользователя растёт безгранично.
  const cnt = await af.countFiles(base, af.MAX_FILES_PER_USER + 1);
  const already = await af.pathExists(safe.abs);
  if (!already && cnt >= af.MAX_FILES_PER_USER) {
    return 'не удалось: в рабочей папке уже ' + cnt + ' файлов (лимит '
      + af.MAX_FILES_PER_USER + '). Удалите ненужные: delete_agent_file(path).';
  }

  const ext = path.extname(rel).toLowerCase();
  let buffer = null;

  if (ext === '.xlsx') {
    // Настоящий Excel: заголовок, автоширина, заморозка шапки.
    // rows может прийти как массив массивов или как текст CSV — принимаем оба.
    let rows = a.rows;
    if (!Array.isArray(rows)) {
      if (typeof a.content === 'string' && a.content.trim()) {
        rows = a.content.split('\n').map((line) => line.split(/\t|;|,/));
      } else rows = [];
    }
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(String(a.sheet || 'Лист1').slice(0, 31));
    for (const r of rows) ws.addRow(Array.isArray(r) ? r : [r]);
    // Шапка: жирная, с заливкой и заморозкой.
    if (rows.length) {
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
    buffer = Buffer.from(await wb.xlsx.writeBuffer());
  } else if (ext === '.docx') {
    // ── Настоящий DOCX, а не текст с расширением (02.12.2026) ────────────
    // ДЕФЕКТ: `.docx` попадал в ветку «текст» и на диск уходил plain text,
    // а в ответе объявлялся MIME Word. Проверка скачивания показала файл
    // 21 байт с подписью `d09fd180` («Пр») вместо ZIP `504b` — Word такой
    // файл не откроет.
    //
    // Собираем настоящий OOXML-пакет через `jszip` (он уже в зависимостях:
    // нужен ExcelJS). Библиотеку `docx` не используем специально: на проде
    // её нет, и вызов падал с «Cannot find module 'docx'».
    const raw = String(a.content == null ? '' : a.content);
    if (!raw && !already) {
      return 'не удалось: пустое содержимое (content). Для пустого файла передайте content=""';
    }
    const escXml = (v) => String(v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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
    buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  } else {
    const content = String(a.content == null ? '' : a.content);
    if (!content && !already) {
      return 'не удалось: пустое содержимое (content). Для пустого файла передайте content=""';
    }
    buffer = Buffer.from(content, 'utf8');
  }

  const sizeCheck = af.checkSize(buffer.length);
  if (!sizeCheck.ok) return 'не удалось: ' + sizeCheck.error;

  try {
    await fsp.mkdir(path.dirname(safe.abs), { recursive: true });
    // Отказ перезаписи по умолчанию: молча затереть чужой файл — потеря данных.
    if (already && a.overwrite !== true) {
      return 'файл «' + rel + '» уже есть. Чтобы заменить — overwrite=true, '
        + 'чтобы изменить часть — edit_agent_file.';
    }
    await fsp.writeFile(safe.abs, buffer);
  } catch (e) {
    return 'не удалось записать: ' + e.message;
  }

  return JSON.stringify({
    ok: true,
    path: rel,
    size: buffer.length,
    ext,
    // ── Без инструкции «приложи сам» (01.12.2026, письмо 2215) ───────────
    // Раньше здесь стояло «Приложить к карточке: attach_agent_file(...)» —
    // то есть инструкция САМОЙ СЕБЕ. Модель второго вызова не делала, РП
    // файла не видел: Денис Картунов получил «Выполнено действие «Создать
    // файл»… Приложить к карточке: attach_agent_file(…)» и ничего не
    // получил в чат. Привязку делает mimir-agent-tools.write_agent_file,
    // когда знает объект; здесь только факт создания.
    message: 'Файл создан: ' + rel + ' (' + sizeRu(buffer.length) + ').'
  });
}

/**
 * Изменить файл: заменить строку или дописать.
 *
 * Специально НЕ даём «перезаписать всё целиком»: для этого есть
 * `write_agent_file` с `overwrite`. Здесь — точечные правки, как `edit_file`
 * в Cursor: find → replace, либо append.
 */
async function editAgentFile(uid, args) {
  const a = args || {};
  const rel = String(a.path || '').trim();
  if (!rel) return 'не удалось: нужен путь файла (path)';

  const safe = await af.safePath(uid, rel, { mustExist: true });
  if (!safe.ok) return 'не удалось: ' + safe.error;

  const ext = path.extname(rel).toLowerCase();

  // ── Офисные файлы правятся, а не отвергаются (05.12.2026) ────────────
  // Раньше здесь стоял отказ: «файл бинарный, пересоздайте сами». Для РП
  // это не помощь — он прислал документ заказчика и просит поправить
  // формулировку, а пересборка потеряет стили, таблицы и колонтитулы.
  //
  // Теперь docx и xlsx правятся по-настоящему: меняется только текст,
  // разметка остаётся. Перед записью кладётся копия `.bak`.
  if (ext === '.docx' || ext === '.xlsx') {
    const office = require('./office-edit');
    const res = ext === '.docx'
      ? await office.editDocx(safe.abs, a)
      : await office.editXlsx(safe.abs, a);
    if (!res.ok) return 'не удалось: ' + res.error;
    return JSON.stringify({
      ok: true,
      path: rel,
      kind: ext === '.docx' ? 'docx' : 'xlsx',
      count: res.count,
      what: res.what,
      backup: res.backup || null,
      samples: res.samples || [],
      changed: res.changed || [],
      sheets: res.sheets || [],
      message: 'Файл «' + path.basename(rel) + '» исправлен: ' + res.what
        + (res.backup ? '. Копия до правки: ' + res.backup : '')
    });
  }

  if (ext === '.pdf') {
    return 'не удалось: PDF — это готовый оттиск, текст в нём не правится. '
      + 'Пересоберите документ из исходника (docx/xlsx) — тогда правка возможна.';
  }

  let text = '';
  try { text = await fsp.readFile(safe.abs, 'utf8'); } catch (e) {
    return 'не удалось прочитать: ' + e.message;
  }

  let next = null;
  let what = '';

  if (a.append != null && String(a.append) !== '') {
    next = text + (text.endsWith('\n') || !text ? '' : '\n') + String(a.append);
    what = 'дописано в конец';
  } else if (a.find != null && String(a.find) !== '') {
    const find = String(a.find);
    const repl = String(a.replace == null ? '' : a.replace);
    if (text.indexOf(find) < 0) {
      return 'не удалось: текст для замены не найден в «' + rel + '». '
        + 'Проверьте через read_agent_file — возможно, отличается регистр или пробелы.';
    }
    const count = text.split(find).length - 1;
    next = a.all === true ? text.split(find).join(repl) : text.replace(find, repl);
    what = 'заменено вхождений: ' + (a.all === true ? count : 1);
  } else {
    return 'не удалось: нужен либо find+replace (замена), либо append (дописать). '
      + 'Полная перезапись — write_agent_file(overwrite=true).';
  }

  const buf = Buffer.from(next, 'utf8');
  const sizeCheck = af.checkSize(buf.length);
  if (!sizeCheck.ok) return 'не удалось: ' + sizeCheck.error;

  try { await fsp.writeFile(safe.abs, buf); } catch (e) {
    return 'не удалось записать: ' + e.message;
  }
  return JSON.stringify({
    ok: true, path: rel, size: buf.length, what,
    message: 'Файл изменён: ' + rel + ' (' + what + ').'
  });
}

/** Удалить — в корзину, не насовсем: РП может ошибиться. */
async function deleteAgentFile(uid, args) {
  const a = args || {};
  const rel = String(a.path || '').trim();
  if (!rel) return 'не удалось: нужен путь файла (path)';

  const safe = await af.safePath(uid, rel, { mustExist: true });
  if (!safe.ok) return 'не удалось: ' + safe.error;

  const st = await fsp.stat(safe.abs).catch(() => null);
  if (!st) return 'не удалось: файла «' + rel + '» нет';

  const base = await af.ensureUserDir(uid);
  const trash = path.join(base, af.TRASH_DIR);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(trash, stamp + '__' + path.basename(safe.abs));

  try {
    await fsp.mkdir(trash, { recursive: true });
    if (st.isDirectory()) {
      // Папку переносим целиком — с содержимым.
      await fsp.rename(safe.abs, dest);
    } else {
      await fsp.rename(safe.abs, dest);
    }
  } catch (e) {
    return 'не удалось удалить: ' + e.message;
  }
  return JSON.stringify({
    ok: true,
    path: rel,
    moved_to: af.TRASH_DIR + '/' + path.basename(dest),
    message: '«' + rel + '» перемещён в корзину (не удалён насовсем — восстановить можно на сервере).'
  });
}

/** Переименовать или переместить. */
async function moveAgentFile(uid, args) {
  const a = args || {};
  const from = String(a.from || a.path || '').trim();
  const to = String(a.to || '').trim();
  if (!from || !to) return 'не удалось: нужны from и to';

  const src = await af.safePath(uid, from, { mustExist: true });
  if (!src.ok) return 'не удалось: ' + src.error;
  const dst = await af.safePath(uid, to);
  if (!dst.ok) return 'не удалось: ' + dst.error;
  if (await af.pathExists(dst.abs)) {
    return 'не удалось: «' + to + '» уже существует — выберите другое имя';
  }

  try {
    await fsp.mkdir(path.dirname(dst.abs), { recursive: true });
    await fsp.rename(src.abs, dst.abs);
  } catch (e) {
    return 'не удалось переместить: ' + e.message;
  }
  return JSON.stringify({
    ok: true, from, to,
    message: 'Перемещено: ' + from + ' → ' + to
  });
}

/**
 * Приложить файл из рабочей папки к карточке.
 *
 * Через `document-generator.saveDocumentsForEntity` — тот же путь, что у смет
 * и писем: файл сразу виден в карточке, а не лежит «где-то на сервере».
 */
async function attachAgentFile(uid, args) {
  const a = args || {};
  const rel = String(a.path || '').trim();
  if (!rel) return 'не удалось: нужен путь файла (path)';

  const tenderId = Number(a.tender_id) || 0;
  const preId = Number(a.pre_tender_id) || 0;
  if (!tenderId && !preId) {
    return 'не удалось: нужен tender_id или pre_tender_id — иначе файл некуда приложить. '
      + 'Файл остаётся в рабочей папке, его можно приложить позже.';
  }

  const safe = await af.safePath(uid, rel, { mustExist: true });
  if (!safe.ok) return 'не удалось: ' + safe.error;

  const st = await fsp.stat(safe.abs).catch(() => null);
  if (!st || st.isDirectory()) return 'не удалось: «' + rel + '» — не файл';

  const buf = await fsp.readFile(safe.abs).catch((e) => ({ __err: e.message }));
  if (buf && buf.__err) return 'не удалось прочитать: ' + buf.__err;

  const ext = path.extname(rel).toLowerCase();
  const MIME = {
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.pdf': 'application/pdf',
    '.csv': 'text/csv', '.txt': 'text/plain', '.md': 'text/markdown',
    '.json': 'application/json', '.html': 'text/html',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml'
  };

  const docGen = require('./document-generator');
  const kind = preId ? 'pre_tender' : 'tender';
  const id = preId || tenderId;
  try {
    const res = await docGen.saveDocumentsForEntity(kind, id, [{
      filename: path.basename(rel),
      buffer: buf,
      mime: MIME[ext] || 'application/octet-stream',
      kind: 'mimir_agent_file'
    }]);
    const saved = (res && Array.isArray(res.saved)) ? res.saved : [];
    const entry = saved.find((x) => x && x.filename === path.basename(rel)) || saved[0];
    return JSON.stringify({
      ok: true,
      path: rel,
      attached_to: kind,
      entity_id: id,
      url: entry ? '/' + String(entry.file_path || entry.path || '').replace(/^\/+/, '') : null,
      message: 'Файл «' + path.basename(rel) + '» приложен к карточке '
        + (kind === 'tender' ? 'тендера #' + id : 'заявки #' + id)
        + '. РП увидит его в документах карточки.'
    });
  } catch (e) {
    return 'не удалось приложить: ' + (e && e.message ? e.message : 'ошибка сохранения');
  }
}

module.exports = {
  sizeRu,
  dateRu,
  listDir,
  globFiles,
  grepFiles,
  readAgentFile,
  writeAgentFile,
  editAgentFile,
  deleteAgentFile,
  moveAgentFile,
  attachAgentFile
};
