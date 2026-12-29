'use strict';
/**
 * shared-drive-ops.js — операции Мимира с общей папкой офиса.
 *
 * ── Зачем отдельный модуль ────────────────────────────────────────────────
 * `mimir-agent-tools.js` — 18 тысяч строк. Логика работы с общей папкой
 * (листинг, поиск по индексу V569, запись и правка файлов) вынесена сюда,
 * чтобы не раздувать диспетчер и чтобы её можно было проверить отдельным
 * тестом без запуска агента.
 *
 * ── Права ────────────────────────────────────────────────────────────────
 * Решение заказчика 17.12.2026: общая папка доступна ВСЕМ рабочим ролям —
 * чтение, запись и правка. Права проверяются на входе (`canAccessRole`):
 * Мимир работает от имени пользователя чата, а не «от всех».
 *
 * ── Jail ─────────────────────────────────────────────────────────────────
 * Все пути проходят через `shared-drive-fs.resolveSafe` — тот же jail, что у
 * роутов `/api/shared-drive/*`. Выход за корень (`..`, абсолютный путь,
 * симлинк наружу) отклоняется до любой файловой операции.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const driveFs = require('./shared-drive-fs');
const smbBridge = require('./smb-bridge');
const officeEdit = require('./office-edit');
const officeBuild = require('./office-build');

/** Расширения, которые Мимир вправе создавать/перезаписывать в общей папке. */
const WRITABLE_EXT = ['.txt', '.csv', '.md', '.json', '.html', '.xml',
  '.xlsx', '.docx', '.pdf', '.log'];

const TEXT_EXT = ['.txt', '.csv', '.md', '.json', '.html', '.xml', '.log'];

const MIME = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.doc': 'application/msword',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
};

function mimeOf(name) {
  return MIME[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

function sizeRu(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' Б';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ';
  return (n / 1048576).toFixed(1) + ' МБ';
}

/** Отказ по правам роли — одна точка для всех операций. */
function denyIfNoRole(user) {
  const role = user && user.role;
  if (!driveFs.canAccessRole(role)) {
    return 'нельзя: общая папка недоступна для роли ' + String(role || 'без роли')
      + ' — в интерфейсе раздел «Общая папка» тоже закрыт';
  }
  return null;
}

/** Нормализовать относительный путь для ответа (без ведущего слэша). */
function cleanRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

/** Ссылка на скачивание через существующий роут общей папки. */
function downloadUrl(rel) {
  return '/api/shared-drive/download?path=' + encodeURIComponent(cleanRel(rel));
}

/**
 * Листинг каталога общей папки (через SMB-мост — быстро и с кириллицей).
 *
 * @param {{path?:string, limit?:number}} args
 * @returns {Promise<string>}
 */
async function list(args) {
  const a = args || {};
  const rel = cleanRel(a.path || '');
  const limit = Math.max(1, Math.min(300, Number(a.limit) || 100));

  let items;
  try {
    items = await smbBridge.list(rel);
  } catch (e) {
    return 'не удалось прочитать общую папку «' + (rel || 'корень') + '»: '
      + String(e && e.message || 'SMB-мост не ответил').slice(0, 160)
      + '. Проверь путь через поиск (query) или повтори позже.';
  }

  if (!items.length) {
    return 'Папка «' + (rel || 'корень') + '» пуста или не существует. '
      + 'Поиск по всему диску — list_shared_drive(query="часть имени").';
  }

  const dirs = items.filter((i) => i.is_dir);
  const files = items.filter((i) => !i.is_dir);
  const out = ['Общая папка: «' + (rel || 'корень') + '» — папок ' + dirs.length
    + ', файлов ' + files.length + (items.length > limit ? ' (показаны первые ' + limit + ')' : '')];
  let shown = 0;
  for (const d of dirs) {
    if (shown >= limit) break;
    out.push('  [папка] ' + d.name + '/');
    shown += 1;
  }
  for (const f of files) {
    if (shown >= limit) break;
    out.push('  ' + f.name + ' — ' + sizeRu(f.size)
      + (f.mtime ? ' · ' + String(f.mtime).slice(0, 10) : ''));
    shown += 1;
  }
  out.push('');
  out.push('Прочитать: read_file(source="shared_drive", path="<путь>/<файл>"). '
    + 'Отдать в чат: send_file(source="shared_drive", path="...").');
  return out.join('\n');
}

/**
 * Поиск по общей папке: по индексу `shared_drive_index` (V569).
 * Если таблицы нет — честно сообщаем и предлагаем листинг/обход.
 *
 * @param {object} db
 * @param {{query:string, limit?:number, ext?:string, scope?:string}} args
 * @returns {Promise<string>}
 */
async function search(db, args) {
  const a = args || {};
  const q = String(a.query || a.q || '').trim();
  const rawTerms = q.replace(/[«»"]/g, ' ').split(/\s+/).filter((x) => x.length >= 2);
  if (q.length < 2 || !rawTerms.length) {
    return 'не удалось: запрос короче 2 символов — слишком много совпадений';
  }

  const limit = Math.max(1, Math.min(100, Number(a.limit) || 30));
  const extRaw = String(a.ext || '').trim().toLowerCase();
  const scope = cleanRel(a.scope || '');

  if (!db || typeof db.query !== 'function') {
    return 'не удалось: поиск по общей папке недоступен (нет доступа к базе)';
  }

  // ── Многотокенный поиск (17.12.2026) ──────────────────────────────────
  // Живой запрос «паспорт АВД Преус»: раньше искали ВСЮ строку одной
  // подстрокой в `name` — 0 совпадений, потому что «Преус» лежит в папке
  // («АВД Преус 500бар/Паспорт …pdf»), а не в имени файла. Теперь каждое
  // слово обязано встретиться в пути ИЛИ имени (ILIKE), а фильтр по ext
  // и scope — сверху. Это тот же смысл, что у человека: «есть ли слово
  // в пути».
  const terms = Array.from(new Set(rawTerms.map((x) => x.toLowerCase()))).slice(0, 8);
  const params = [];
  const where = [];
  for (const t of terms) {
    params.push(`%${t}%`);
    where.push('(rel_path ILIKE $' + params.length + ' OR name ILIKE $' + params.length + ')');
  }
  if (extRaw) {
    const list = extRaw.split(',').map((e) => (e.startsWith('.') ? e : '.' + e)).filter(Boolean);
    params.push(list);
    where.push('ext = ANY($' + params.length + ')');
  }
  if (scope) {
    params.push(scope + '/%');
    where.push('rel_path LIKE $' + params.length);
  }
  params.push(limit);

  let rows;
  try {
    const r = await db.query(
      `SELECT rel_path, name, is_dir, size_bytes, mtime, ext
         FROM shared_drive_index
        WHERE ${where.join(' AND ')}
        ORDER BY
          CASE WHEN lower(name) = lower($${params.length + 1}) THEN 0
               WHEN lower(name) LIKE lower($${params.length + 1}) || '%' THEN 1
               ELSE 2 END,
          mtime DESC NULLS LAST
        LIMIT $${params.length}`,
      [...params, q]
    );
    rows = r.rows;
  } catch (e) {
    if (/shared_drive_index/.test(String(e.message || ''))) {
      return 'поиск по индексу ещё не готов (таблица shared_drive_index не создана). '
        + 'Смотри папку напрямую: list_shared_drive(path="ObshayaAsgard")';
    }
    return 'не удалось выполнить поиск: ' + String(e.message || '').slice(0, 140);
  }

  // ── AND по имени пуст — пробуем OR с рангом (18.12.2026) ─────────────
  // «каналоочистительная машина» не встречается в именах целиком, а файл
  // «Перечень имущества и оборудования» содержит «машины»/«оборудование».
  // Возвращаем по одному совпадению любого слова, отсортировано по числу
  // совпавших слов, — модель видит кандидата, а не «ничего не найдено».
  if (!rows.length && terms.length > 1) {
    try {
      const orWhere = [];
      const orParams = [];
      const score = [];
      for (const t of terms.slice(0, 6)) {
        orParams.push(`%${t}%`);
        const p = '$' + orParams.length;
        orWhere.push('(rel_path ILIKE ' + p + ' OR name ILIKE ' + p + ')');
        score.push('(CASE WHEN rel_path ILIKE ' + p + ' OR name ILIKE ' + p + ' THEN 1 ELSE 0 END)');
      }
      if (extRaw) {
        const list = extRaw.split(',').map((e) => (e.startsWith('.') ? e : '.' + e)).filter(Boolean);
        orParams.push(list);
        orWhere.push('ext = ANY($' + orParams.length + ')');
      }
      if (scope) {
        orParams.push(scope + '/%');
        orWhere.push('rel_path LIKE $' + orParams.length);
      }
      orParams.push(limit);
      const rr = await db.query(
        `SELECT rel_path, name, is_dir, size_bytes, mtime, ext,
                (${score.join(' + ')}) AS score
           FROM shared_drive_index
          WHERE ${orWhere.join(' AND ')}
          ORDER BY score DESC, mtime DESC NULLS LAST
          LIMIT $${orParams.length}`,
        orParams
      );
      rows = rr.rows || [];
    } catch (_) { /* остаёмся без fallback */ }
  }

  // ── Поиск по содержимому (OCR) — 18.12.2026 ──────────────────────────
  // Раньше list_shared_drive(query) искал только по имени и пути. Живой
  // разбор: «биоорганическ»/«21.10.60-...» есть в тексте документов, а не
  // в имени — модель получала пустоту и шла дальше. Теперь дополнительно
  // смотрим shared_drive_ocr (status='done') и отдаём фрагмент с путём.
  //
  // 18.12.2026 (вечер): ИСКАЛИ ПО AND ВСЕХ СЛОВ. Запрос «каналоочистительная
  // машина» не находил перечень имущества, где написано «А/М Камаз АКН /
  // илосос / Автоцистерна промысловая» — модель делала вывод «техники нет».
  // Теперь по содержимому — OR с рангом: документ, где встретилось больше
  // слов запроса, выше; одно совпадение уже даёт кандидата, а модель решает
  // по фрагменту.
  let ocrHits = [];
  if (terms.length) {
    try {
      const conds = [];
      const ovals = [];
      const scoreParts = [];
      for (const t of terms.slice(0, 6)) {
        ovals.push(`%${t}%`);
        const p = '$' + ovals.length;
        conds.push('ocr_text ILIKE ' + p);
        scoreParts.push('(CASE WHEN ocr_text ILIKE ' + p + ' THEN 1 ELSE 0 END)');
      }
      ovals.push(Math.min(10, Math.max(4, limit)));
      const or = await db.query(
        `SELECT rel_path, ocr_text, (${scoreParts.join(' + ')}) AS score
           FROM shared_drive_ocr
          WHERE status = 'done' AND ocr_text IS NOT NULL
            AND (${conds.join(' OR ')})
          ORDER BY score DESC, processed_at DESC NULLS LAST, id DESC
          LIMIT $${ovals.length}`,
        ovals
      );
      ocrHits = or.rows || [];
    } catch (_) { ocrHits = []; }
  }

  if (!rows.length && !ocrHits.length) {
    return 'По запросу «' + q + '» в общей папке ничего не найдено'
      + (scope ? ' в папке «' + scope + '»' : '') + '. '
      + 'Попробуй одно-два слова (короче), синоним (например «илосос»/«АКН»/«перечень»/«ПТС») '
      + 'или посмотри папку: list_shared_drive(path="ObshayaAsgard").';
  }

  const out = ['Найдено в общей папке: ' + rows.length + ' по имени/пути (запрос «' + q + '»)' ];
  for (const r of rows) {
    out.push('  ' + r.rel_path + (r.is_dir ? '/' : ' — ' + sizeRu(r.size_bytes))
      + (r.mtime ? ' · ' + String(r.mtime).slice(0, 10) : ''));
  }
  if (ocrHits.length) {
    out.push('');
    out.push('Найдено по содержимому (OCR): ' + ocrHits.length);
    for (const h of ocrHits) {
      const txt = String(h.ocr_text || '').replace(/\s+/g, ' ');
      const tl = txt.toLowerCase();
      let pos = -1;
      for (const t of terms) { pos = tl.indexOf(t); if (pos >= 0) break; }
      const frag = pos >= 0
        ? txt.slice(Math.max(0, pos - 160), Math.min(txt.length, pos + 260))
        : txt.slice(0, 300);
      const sc = Number(h.score) || 0;
      out.push('  ' + h.rel_path + ' (совпало слов: ' + sc + '/' + Math.min(terms.length, 6)
        + ') — «…' + frag + '…»');
    }
  }
  out.push('');
  out.push('Прочитать: read_file(source="shared_drive", path="<путь из списка>") — mode=text отдаёт текст целиком по offset; для скана без текста mode=pages.');
  return out.join('\n');
}

/**
 * Создать или перезаписать файл в общей папке.
 *
 * Формат определяется расширением:
 *   .xlsx — rows (массив строк) или content (строки через перенос);
 *   .docx — content (текст);
 *   .pdf  — content (пересборка PDF с кириллицей) или base64 (готовые байты);
 *   текст/csv/md/json/html/xml — content;
 *   любой из разрешённых — base64 (точная замена байтов).
 *
 * @param {object} user
 * @param {{path:string, content?:string, rows?:Array, sheet?:string,
 *          base64?:string, overwrite?:boolean}} args
 * @returns {Promise<string>}
 */
async function writeFile(user, args) {
  const denied = denyIfNoRole(user);
  if (denied) return denied;

  const a = args || {};
  const rawPath = String(a.path || a.name || '').trim();
  if (!rawPath) return 'не удалось: нужен path — путь файла в общей папке (например «ObshayaAsgard/отчёт.xlsx»)';

  const relIn = cleanRel(rawPath);
  if (!relIn) return 'не удалось: нужен path файла, а не корень папки';
  const ext = path.extname(relIn).toLowerCase();
  if (!WRITABLE_EXT.includes(ext)) {
    return 'нельзя: формат «' + (ext || 'без расширения') + '» не поддерживается для записи. '
      + 'Разрешены: ' + WRITABLE_EXT.join(', ');
  }

  let safe;
  try {
    safe = await driveFs.resolveSafe(relIn, { allowMissing: true });
  } catch (e) {
    return 'нельзя: ' + String(e.message || 'некорректный путь').slice(0, 160);
  }

  let exists = false;
  try { exists = (await fsp.stat(safe.abs)).isFile(); } catch (_) { exists = false; }
  if (exists && a.overwrite !== true) {
    return 'файл «' + relIn + '» уже есть в общей папке. Чтобы заменить целиком — overwrite=true, '
      + 'чтобы изменить часть — edit_shared_file(path, find, replace).';
  }

  // Сборка содержимого.
  let buffer = null;
  try {
    if (a.base64 != null && String(a.base64).trim()) {
      buffer = Buffer.from(String(a.base64).replace(/^data:[^;]+;base64,/, ''), 'base64');
    } else if (ext === '.xlsx') {
      let rows = a.rows;
      if (!Array.isArray(rows)) {
        const text = String(a.content == null ? '' : a.content);
        rows = text.trim()
          ? text.split(/\r?\n/).map((line) => line.split(/\t|;|,/))
          : [];
      }
      buffer = await officeBuild.buildXlsxBuffer(rows, a.sheet);
    } else if (ext === '.docx') {
      const content = String(a.content == null ? '' : a.content);
      if (!content.trim()) return 'не удалось: пустое содержимое (content) для docx';
      buffer = await officeBuild.buildDocxBuffer(content);
    } else if (ext === '.pdf') {
      const content = String(a.content == null ? '' : a.content);
      if (!content.trim()) {
        return 'не удалось: для PDF нужен content (текст для пересборки) или base64 (готовые байты)';
      }
      buffer = await officeBuild.buildPdfBuffer(content);
    } else {
      buffer = Buffer.from(String(a.content == null ? '' : a.content), 'utf8');
    }
  } catch (e) {
    return 'не удалось собрать файл: ' + String(e && e.message || 'ошибка').slice(0, 160);
  }
  if (!buffer || !buffer.length) {
    return 'не удалось: пустое содержимое файла';
  }
  if (buffer.length > 50 * 1024 * 1024) {
    return 'нельзя: файл больше 50 МБ — слишком большой для общей папки';
  }

  // Родительские папки — внутри jail, создаём при необходимости.
  try {
    await fsp.mkdir(path.dirname(safe.abs), { recursive: true });
  } catch (e) {
    return 'нельзя: папка не создаётся — ' + String(e.message || '').slice(0, 140);
  }

  let backup = null;
  if (exists) {
    try {
      const bak = safe.abs + '.bak';
      await fsp.copyFile(safe.abs, bak);
      backup = cleanRel(relIn + '.bak');
    } catch (_) { backup = null; }
  }

  try {
    await driveFs.writeFileAtomic(safe.abs, buffer);
  } catch (e) {
    return 'не удалось записать в общую папку: ' + String(e.message || '').slice(0, 160);
  }

  // Проверка факта: файл реально на диске и нужного размера.
  let st = null;
  try { st = await fsp.stat(safe.abs); } catch (_) { st = null; }
  if (!st || st.size !== buffer.length) {
    return 'не удалось: файл записан, но проверка размера не сошлась ('
      + (st ? st.size : 'нет файла') + ' против ' + buffer.length + ')';
  }

  return JSON.stringify({
    ok: true,
    file: path.basename(safe.abs),
    path: cleanRel(relIn),
    size: st.size,
    ext,
    mime: mimeOf(safe.abs),
    kind: 'shared_drive',
    url: downloadUrl(relIn),
    download_url: downloadUrl(relIn),
    backup,
    message: 'Файл «' + path.basename(safe.abs) + '» ' + (exists ? 'перезаписан' : 'создан')
      + ' в общей папке: ' + cleanRel(relIn) + ' (' + sizeRu(st.size) + ')'
      + (backup ? '. Копия до правки: ' + backup : '')
  });
}

/**
 * Отредактировать файл в общей папке.
 *
 *   docx/xlsx  — office-edit (стили, таблицы, колонтитулы сохраняются);
 *   pdf        — пересборка из content (текст) или замена байтов base64;
 *   текст/CSV  — find+replace, append или полная замена content.
 *
 * @param {object} user
 * @param {{path:string, find?:string, replace?:string, all?:boolean,
 *          append?:string, content?:string, base64?:string,
 *          cell?:string, sheet?:string}} args
 * @returns {Promise<string>}
 */
async function editFile(user, args) {
  const denied = denyIfNoRole(user);
  if (denied) return denied;

  const a = args || {};
  const relIn = cleanRel(a.path || '');
  if (!relIn) return 'не удалось: нужен path — путь файла в общей папке';

  let safe;
  try {
    safe = await driveFs.resolveSafe(relIn);
  } catch (e) {
    return 'не найдено: ' + String(e.message || 'файл не найден').slice(0, 160)
      + '. Найди файл: list_shared_drive(query="часть имени").';
  }
  let st0;
  try { st0 = await fsp.stat(safe.abs); } catch (_) { st0 = null; }
  if (!st0 || !st0.isFile()) return 'нельзя: это папка, а не файл';

  const ext = path.extname(relIn).toLowerCase();

  // ── Офисные документы: правка на месте, с бэкапом ─────────────────────
  if (ext === '.docx' || ext === '.xlsx') {
    const res = ext === '.docx'
      ? await officeEdit.editDocx(safe.abs, a)
      : await officeEdit.editXlsx(safe.abs, a);
    if (!res || !res.ok) return 'не удалось: ' + String((res && res.error) || 'правка не выполнена').slice(0, 300);
    let st1 = null;
    try { st1 = await fsp.stat(safe.abs); } catch (_) { st1 = null; }
    if (!st1 || st1.size === 0) return 'не удалось: после правки файл пуст или пропал';
    return JSON.stringify({
      ok: true,
      file: path.basename(safe.abs),
      path: relIn,
      size: st1.size,
      ext,
      mime: mimeOf(safe.abs),
      kind: 'shared_drive',
      count: res.count,
      what: res.what,
      backup: res.backup || null,
      samples: res.samples || [],
      changed: res.changed || [],
      sheets: res.sheets || [],
      url: downloadUrl(relIn),
      download_url: downloadUrl(relIn),
      message: 'Файл «' + path.basename(safe.abs) + '» исправлен в общей папке: ' + res.what
        + (res.backup ? '. Копия до правки: ' + res.backup : '')
    });
  }

  // ── PDF: только пересборка/замена целиком ─────────────────────────────
  if (ext === '.pdf') {
    let buf = null;
    if (a.base64 != null && String(a.base64).trim()) {
      buf = Buffer.from(String(a.base64).replace(/^data:[^;]+;base64,/, ''), 'base64');
    } else if (a.content != null && String(a.content).trim()) {
      try { buf = await officeBuild.buildPdfBuffer(String(a.content)); }
      catch (e) { return 'не удалось собрать PDF: ' + String(e.message || '').slice(0, 160); }
    } else {
      return 'нельзя: PDF — готовый оттиск, построчно текст в нём не правится. '
        + 'Передай content (пересобрать PDF из текста) или base64 (заменить файл целиком); '
        + 'исходный docx/xlsx правь через edit_shared_file.';
    }
    if (!buf || !buf.length) return 'не удалось: пустой PDF';
    const bak = safe.abs + '.bak';
    try { await fsp.copyFile(safe.abs, bak); } catch (_) {}
    try { await driveFs.writeFileAtomic(safe.abs, buf); }
    catch (e) { return 'не удалось записать PDF: ' + String(e.message || '').slice(0, 160); }
    let st1 = null;
    try { st1 = await fsp.stat(safe.abs); } catch (_) { st1 = null; }
    if (!st1 || st1.size !== buf.length) return 'не удалось: проверка размера PDF не сошлась';
    return JSON.stringify({
      ok: true,
      file: path.basename(safe.abs),
      path: relIn,
      size: st1.size,
      ext,
      mime: 'application/pdf',
      kind: 'shared_drive',
      what: 'PDF пересобран',
      backup: cleanRel(relIn + '.bak'),
      url: downloadUrl(relIn),
      download_url: downloadUrl(relIn),
      message: 'PDF «' + path.basename(safe.abs) + '» пересобран в общей папке ('
        + sizeRu(st1.size) + '). Копия до правки: ' + cleanRel(relIn + '.bak')
    });
  }

  // ── Текст и табличные текстовые файлы ─────────────────────────────────
  if (!TEXT_EXT.includes(ext)) {
    return 'нельзя: формат «' + (ext || 'без расширения') + '» не редактируется. '
      + 'Для замены целиком — write_shared_file(path, overwrite=true).';
  }

  let text = '';
  try { text = await fsp.readFile(safe.abs, 'utf8'); }
  catch (e) { return 'не удалось прочитать файл: ' + String(e.message || '').slice(0, 140); }

  let next = null;
  let what = '';
  if (a.content != null) {
    next = String(a.content);
    what = 'содержимое заменено целиком';
  } else if (a.append != null && String(a.append) !== '') {
    next = text + (text.endsWith('\n') || !text ? '' : '\n') + String(a.append);
    what = 'дописано в конец';
  } else if (a.find != null && String(a.find) !== '') {
    const find = String(a.find);
    const repl = String(a.replace == null ? '' : a.replace);
    if (text.indexOf(find) < 0) {
      return 'не удалось: текст для замены не найден в «' + relIn + '». '
        + 'Проверь через read_file(source="shared_drive", path="' + relIn + '") — '
        + 'возможно, отличается регистр или пробелы.';
    }
    const count = text.split(find).length - 1;
    next = a.all === true ? text.split(find).join(repl) : text.replace(find, repl);
    what = 'заменено вхождений: ' + (a.all === true ? count : 1);
  } else {
    return 'не удалось: нужен find+replace (замена), append (дописать) или content (заменить целиком)';
  }

  const buf = Buffer.from(next, 'utf8');
  if (buf.length > 50 * 1024 * 1024) return 'нельзя: файл больше 50 МБ';

  try { await fsp.copyFile(safe.abs, safe.abs + '.bak'); } catch (_) {}
  try { await driveFs.writeFileAtomic(safe.abs, buf); }
  catch (e) { return 'не удалось записать файл: ' + String(e.message || '').slice(0, 160); }

  // Проверка факта: перечитываем и сверяем содержимое.
  let check = '';
  try { check = await fsp.readFile(safe.abs, 'utf8'); }
  catch (_) { return 'не удалось: файл записан, но повторно не читается'; }
  if (check !== next) return 'не удалось: содержимое после записи не совпало с ожидаемым';

  return JSON.stringify({
    ok: true,
    file: path.basename(safe.abs),
    path: relIn,
    size: buf.length,
    ext,
    mime: mimeOf(safe.abs),
    kind: 'shared_drive',
    what,
    backup: cleanRel(relIn + '.bak'),
    url: downloadUrl(relIn),
    download_url: downloadUrl(relIn),
    message: 'Файл «' + path.basename(safe.abs) + '» изменён в общей папке: ' + what
      + '. Копия до правки: ' + cleanRel(relIn + '.bak')
  });
}

module.exports = {
  WRITABLE_EXT,
  TEXT_EXT,
  MIME,
  mimeOf,
  sizeRu,
  downloadUrl,
  list,
  search,
  writeFile,
  editFile
};
