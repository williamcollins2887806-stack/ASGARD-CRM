'use strict';
/**
 * preview.js — предпросмотр вложений тендера БЕЗ скачивания.
 *
 * ── Задача (запрос РП 16.11.2026) ────────────────────────────────────────
 * РП видит список файлов тендера и должен ЗАГЛЯНУТЬ внутрь, не скачивая:
 *   • архив (7z/zip/rar) — листинг, вход в папки, скачивание ОДНОГО файла;
 *   • Excel / Word / текст — содержимое таблицей/текстом;
 *   • PDF — встроенный просмотрщик браузера;
 *   • картинки, включая TIF (браузер его не умеет) — конвертация в PNG;
 *   • архив в архиве — рекурсивно, с ограничением глубины.
 *
 * ── Почему не «просто отдать файл» ───────────────────────────────────────
 * 1. TIF/TIFF браузер не показывает вовсе — нужна конвертация.
 * 2. Архивы отдавать целиком нельзя: 10 МБ 7z с сотней сканов — это не
 *    предпросмотр. Нужен листинг и точечная выдача.
 * 3. Word/Excel в браузере тоже не откроются — извлекаем текст/таблицу.
 * 4. Безопасность: путь внутри архива приходит от клиента. Любой «..»,
 *    абсолютный путь или симлинк = попытка выйти за пределы архива.
 *
 * ── Что НЕ делается ──────────────────────────────────────────────────────
 * Ничего не пишется на диск насовсем: распакованное живёт во временном
 * каталоге и удаляется сразу после ответа. Кэш не заводим — файлы тендера
 * редко открывают повторно, а место на проде конечно.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

/** Лимиты: предпросмотр не должен съедать память и время запроса. */
const LIMITS = {
  archiveMaxBytes: 300 * 1024 * 1024, // больше не открываем — не предпросмотр
  archiveEntries: 3000,               // строк листинга максимум
  innerFileMaxBytes: 60 * 1024 * 1024,
  textMaxChars: 400000,
  xlsxMaxRows: 400,
  xlsxMaxCols: 40,
  depth: 2                            // архив в архиве — не глубже
};

const ARCHIVE_EXT = new Set(['.7z', '.zip', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const TIFF_EXT = new Set(['.tif', '.tiff']);
const TEXT_EXT = new Set(['.txt', '.csv', '.log', '.md', '.json', '.xml', '.html', '.htm', '.ini', '.yml', '.yaml']);
const DOCX_EXT = new Set(['.docx', '.doc']);
const XLSX_EXT = new Set(['.xlsx', '.xls', '.xlsm']);
// ── Добавлено после проверки на Апатите (16.11.2026) ─────────────────────
// В тендерных архивах часто встречаются:
//   .rtf  — «Т-101 чистка трубок.rtf» (ТЗ по лоту);
//   .odt/.ods — OpenDocument из бесплатных редакторов;
//   .pptx — презентации с требованиями;
//   .eml/.msg — переписка, приложенная к тендеру.
// Все они раньше попадали в `other` и не открывались вовсе.
const RTF_EXT = new Set(['.rtf']);
const ODF_EXT = new Set(['.odt', '.ods', '.odp']);
const PPTX_EXT = new Set(['.pptx', '.ppt']);

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

function kindOf(name) {
  const e = extOf(name);
  if (ARCHIVE_EXT.has(e)) return 'archive';
  if (TIFF_EXT.has(e)) return 'tiff';
  if (IMAGE_EXT.has(e)) return 'image';
  if (e === '.pdf') return 'pdf';
  if (DOCX_EXT.has(e)) return 'doc';
  if (XLSX_EXT.has(e)) return 'sheet';
  if (RTF_EXT.has(e)) return 'rtf';
  if (ODF_EXT.has(e)) return 'odf';
  if (PPTX_EXT.has(e)) return 'slides';
  if (TEXT_EXT.has(e)) return 'text';
  return 'other';
}

/**
 * Определить вид файла, когда расширение потеряно в имени.
 *
 * ── Зачем (дефект 16.11.2026, тендер 2170) ───────────────────────────────
 * Имя `..._Аммиак-2_2560758_v1_v1_.pdf` в базе обрезается при выводе, и
 * `extOf` получает строку без `.pdf` — файл уходит в «other» и вместо
 * PDF-просмотрщика отдаётся как поток байтов. Пользователь видит пустоту.
 *
 * Здесь смотрим не имя, а сигнатуру: PDF всегда начинается с «%PDF»,
 * zip-архивы с «PK», а xlsx — это тоже zip. TIF — «II*\0» или «MM\0*».
 * Такой способ надёжнее расширения: его нельзя подделать переименованием.
 */
function sniffKind(buffer) {
  if (!buffer || buffer.length < 8) return null;
  const b = buffer;
  // %PDF
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
  // PK\x03\x04 — zip (или xlsx/docx, различим по содержимому позже)
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) return 'zip';
  // 7z
  if (b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf) return 'archive';
  // RAR
  if (b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21) return 'archive';
  // TIFF: II*\0 (little) или MM\0* (big)
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00)
    || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) return 'tiff';
  // PNG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  // GIF
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  return null;
}

/**
 * Безопасное имя внутри архива.
 *
 * Всё, что приходит от клиента, — недоверенное. Возвращаем null, если путь
 * пытается выйти наружу или это абсолютный путь.
 */
function safeInnerPath(rel) {
  const raw = String(rel || '').replace(/\\/g, '/').trim();
  if (!raw) return null;
  if (raw.length > 800) return null;
  if (raw.startsWith('/')) return null;
  const parts = raw.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'asgard-prev-'));
}

async function rmrf(dir) {
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch (_) { /* уже нет */ }
}

/**
 * Является ли путь ПАПКОЙ внутри архива (а не файлом).
 *
 * Дефект 18.11.2026 (тендер 2170, «Ведомости дефектов.7z»): клиент передаёт
 * `inner`, когда пользователь ВХОДИТ в папку — но роут `/preview/archive/:id`
 * пытался «извлечь» её как файл. Папку 7z не извлекает, `extractOne` уходил в
 * `extractByIndex`, где при ненайденном пути стоял `idx = idx < 0 ? 0`, то есть
 * брал ПЕРВЫЙ файл архива (`asgard_1.tif`), и листинг падал с 415
 * «Cannot open the file as archive». Правильный ответ на папку — листинг всего
 * архива: клиент сам фильтрует по префиксу.
 */
async function isArchiveDir(absPath, innerRel) {
  const safe = safeInnerPath(innerRel);
  if (!safe) return false;
  const list = await listArchive(absPath);
  if (!list || !list.ok) return false;
  const want = safe.replace(/\/$/, '');
  const entries = list.entries || [];

  /* Явная запись папки (Attributes = D). */
  if (entries.some((e) => e && e.dir
    && String(e.path).replace(/\\/g, '/').replace(/\/$/, '') === want)) return true;

  /* Неявная папка: своей записи нет, но внутри есть файлы. Встречается, когда
     архив собран без сохранения пустых каталогов; пользователь всё равно
     видит папку в дереве, потому что фронт строит её из префикса путей. */
  const prefix = want + '/';
  return entries.some((e) => e && String(e.path).replace(/\\/g, '/').startsWith(prefix));
}

/**
 * Листинг архива через 7z.
 *
 * `7z l -slt` даёт машиночитаемые поля (Path/Size/Folder), а не позиционную
 * таблицу — по ней и строим дерево. Формат один для 7z/zip/rar/tar, поэтому
 * отдельные библиотеки под каждый не нужны.
 */
async function listArchive(absPath) {
  const stat = await fsp.stat(absPath).catch(() => null);
  if (!stat) return { ok: false, error: 'файл не найден' };
  if (stat.size > LIMITS.archiveMaxBytes) {
    return { ok: false, error: 'архив больше ' + Math.round(LIMITS.archiveMaxBytes / 1048576) + ' МБ' };
  }

  let out = '';
  try {
    const r = await execFileAsync('7z', ['l', '-slt', '-ba', absPath], {
      maxBuffer: 32 * 1024 * 1024,
      timeout: 60000
    });
    out = String(r.stdout || '');
  } catch (e) {
    // 7z пишет часть вывода в stdout даже при ошибке (например, битый архив)
    out = String((e && e.stdout) || '');
    if (!out) return { ok: false, error: 'не удалось прочитать архив: ' + ((e && e.message) || '?') };
  }

  const entries = [];
  let cur = {};

  // ── Перекодировка имён НЕ ДЕЛАЕТСЯ (дефект 16.11.2026, Апатит) ──────────
  // Внутренний ZIP в RAR хранит имена в cp866 без флага UTF-8. 7z отдаёт
  // их уже как U+FFFD (`efbfbd`), то есть байты потеряны при чтении.
  // Обратного преобразования НЕ СУЩЕСТВУЕТ: любая попытка «полечить»
  // превращала нормальную кириллицу RAR в «¤¤¤¤¤¤» и ломала рабочие архивы.
  //
  // Поэтому имена показываем как есть (с вопросами в конце), а извлечение
  // идёт ПО ИНДЕКСУ — см. extractByIndex. Пользователю важен файл,
  // а не точное имя: содержимое открывается по порядку из листинга.
  const flush = () => {
    if (!cur || !cur.Path) { cur = {}; return; }
    // ── Папка определяется по `Attributes`, а не по `Folder` (дефект 17.11.2026) ──
    // `7z l -slt -ba` для 7z/zip пишет признак каталога как `Attributes = D`,
    // а поле `Folder = +` в этом режиме не выводит вовсе. Старая проверка
    // (`Folder === '+'` или слэш на конце пути) не срабатывала НИ РАЗУ:
    // папка считалась файлом размером 0 Б, войти в неё было нельзя, а все
    // файлы внутри отфильтровывались как «не из этой папки». На тендере 2172
    // (КАО Азот) архив «Техническое задание и приложения.7z» показывал
    // «1 элементов · 0 Б» и не открывался ни один файл.
    const attrs = String(cur.Attributes || '');
    const isDir = /(^|\s)D(\s|$)/.test(attrs)
      || String(cur.Folder || '').toLowerCase() === '+'
      || /\/$/.test(cur.Path);
    const name = String(cur.Path).replace(/\\/g, '/');
    entries.push({
      path: name,
      name: name.replace(/\/$/, '').split('/').pop() || name,
      dir: isDir,
      size: Number(cur.Size) || 0,
      packed: Number(cur['Packed Size']) || 0,
      modified: cur['Modified'] || null,
      kind: isDir ? 'dir' : kindOf(name)
    });
    cur = {};
  };
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) { flush(); continue; }
    const m = line.match(/^([A-Za-z][A-Za-z ]*?)\s*=\s?(.*)$/);
    if (m) cur[m[1].trim()] = m[2];
  }
  flush();

  // ── Синтетические папки (дефект #2225, 01.12.2026) ─────────────────────
  // ZIP часто кладёт всё в одну корневую папку, а `7z l -slt` НЕ отдаёт
  // отдельную запись Attributes=D на эту папку — только файлы с путём
  // `Папка/файл.docx`. UI-фильтр в AsgardPreview показывает только
  // непосредственных детей текущего prefix: на корне rest содержит `/` →
  // «Папка пуста», хотя внутри 20 файлов. Добавляем недостающие
  // промежуточные каталоги по сегментам пути.
  const knownDirs = new Set(
    entries.filter((e) => e.dir).map((e) => String(e.path || '').replace(/\/$/, ''))
  );
  const knownPaths = new Set(entries.map((e) => String(e.path || '').replace(/\/$/, '')));
  const synth = [];
  for (const e of entries) {
    const parts = String(e.path || '').replace(/\\/g, '/').split('/').filter(Boolean);
    // для файла — все предки; для папки — предки без неё самой
    const last = e.dir ? parts.length - 1 : parts.length;
    for (let i = 1; i <= last; i += 1) {
      const dirPath = parts.slice(0, i).join('/');
      if (!dirPath || knownDirs.has(dirPath) || knownPaths.has(dirPath)) continue;
      knownDirs.add(dirPath);
      knownPaths.add(dirPath);
      synth.push({
        path: dirPath,
        name: parts[i - 1],
        dir: true,
        size: 0,
        packed: 0,
        modified: null,
        kind: 'dir',
        synthetic: true
      });
    }
  }
  if (synth.length) entries.push(...synth);

  const files = entries.filter((e) => !e.dir);
  const total = files.reduce((s, e) => s + (e.size || 0), 0);
  const truncated = entries.length > LIMITS.archiveEntries;
  return {
    ok: true,
    entries: entries.slice(0, LIMITS.archiveEntries),
    count: entries.length,
    files: files.length,
    total_bytes: total,
    truncated
  };
}

/**
 * Извлечь ОДИН файл из архива во временный каталог.
 *
 * ── Потерянные имена в ZIP (дефект 16.11.2026, Апатит) ────────────────────
 * Внутренний ZIP в RAR отдаёт имена как U+FFFD (`efbfbd` в UTF-8): байты
 * cp866 уже потеряны при чтении, восстановить их НЕЛЬЗЯ — обратного
 * преобразования не существует. Именно поэтому «архив в архиве не
 * открывается»: путь из листинга не совпадает ни с чем.
 *
 * Обход: если в запрошенном пути есть U+FFFD, извлекаем ВЕСЬ архив во
 * временный каталог и берём файл ПО ИНДЕКСУ в отсортированном списке —
 * тот же порядок, что показан клиенту в листинге. Имя на диске при этом
 * тоже битое, но оно совпадает с тем, что 7z реально создал.
 */
async function extractOne(absArchive, innerRel, opts) {
  const safe = safeInnerPath(innerRel);
  if (!safe) return { ok: false, error: 'некорректный путь внутри архива' };
  const hasLoss = /\uFFFD/.test(safe);

  const dir = await tmpDir();
  try {
    if (!hasLoss) {
      // Обычный путь: 7z достаёт ровно запрошенный файл.
      try {
        await execFileAsync('7z', ['x', '-y', '-o' + dir, absArchive, safe], {
          maxBuffer: 16 * 1024 * 1024,
          timeout: 90000
        });
      } catch (e) {
        // 7z вернул ненулевой код — возможно, из-за кодировки. Идём обходом.
        await rmrf(dir);
        return await extractByIndex(absArchive, safe, opts);
      }
      const target = path.join(dir, ...safe.split('/'));
      const stat = await fsp.stat(target).catch(() => null);
      if (stat && stat.isFile()) {
        if (stat.size > LIMITS.innerFileMaxBytes) {
          await rmrf(dir);
          return { ok: false, error: 'файл внутри архива слишком большой для предпросмотра' };
        }
        return { ok: true, filePath: target, cleanDir: dir, size: stat.size, name: path.basename(target) };
      }
      // Не нашли — тоже обходом.
      await rmrf(dir);
      return await extractByIndex(absArchive, safe, opts);
    }
    return await extractByIndex(absArchive, safe, opts);
  } catch (e) {
    await rmrf(dir);
    return { ok: false, error: 'не удалось извлечь: ' + ((e && e.message) || '?') };
  }
}

/**
 * Извлечь весь архив и взять файл по порядковому номеру.
 * Порядок 7z стабилен: листинг и распаковка идут в одной последовательности.
 */
async function extractByIndex(absArchive, wantedPath, opts) {
  const dir = await tmpDir();
  try {
    // Список в том же порядке, что листинг для клиента.
    let listing = '';
    try {
      const r = await execFileAsync('7z', ['l', '-slt', '-ba', absArchive], {
        maxBuffer: 32 * 1024 * 1024, timeout: 60000
      });
      listing = String(r.stdout || '');
    } catch (_) { listing = ''; }

    const paths = [];
    const dirPaths = new Set();
    let cur = {};
    /* Путь нормализуем к прямым слэшам: listArchive отдаёт клиенту именно
       такой вид, и `inner` приходит с `/`. На Windows 7z печатает `\`, и без
       нормализации путь из листинга не совпадал ни с чем (на Linux баг был
       невидим — там 7z сразу даёт `/`). */
    const norm = (p) => String(p || '').replace(/\\/g, '/');
    const closeEntry = () => {
      if (!cur.Path) { cur = {}; return; }
      const p = norm(cur.Path);
      paths.push(p);
      if (/(^|\s)D(\s|$)/.test(String(cur.Attributes || '')) || /\/$/.test(p)) dirPaths.add(p);
      cur = {};
    };
    /* ── Папки отличаем по Attributes (дефект 18.11.2026) ────────────────
       `7z l -slt -ba` для папки пишет `Attributes = D drwxrwxrwx` и НЕ ставит
       слэш в конце пути. Старый фильтр `!/\/$/` считал такую запись ФАЙЛОМ,
       поэтому путь папки («Ведомости дефектов») находился среди filePaths, и
       её «извлечение» отдавало файл под тем же номером — на архиве тендера
       2170 это был `asgard_1.tif`, а листинг падал с 415. */
    for (const line of listing.split(/\r?\n/)) {
      if (!line.trim()) { closeEntry(); continue; }
      const m = line.match(/^([A-Za-z][A-Za-z ]*?)\s*=\s?(.*)$/);
      if (!m) continue;
      const key = m[1].trim();
      /* Новая запись начинается с `Path =` — если Path уже есть, предыдущую
         надо закрыть ДО перезаписи. Без этого терялись все записи, кроме
         последней: между блоками 7z не всегда печатает пустую строку. */
      if (key === 'Path' && cur.Path) closeEntry();
      cur[key] = m[2];
    }
    closeEntry();
    // Папка — это не файл: её нельзя «извлечь», и она не участвует в индексе.
    const isDirPath = (p) => dirPaths.has(p) || /\/$/.test(p);
    const wanted = norm(wantedPath);
    // Имена могут быть битыми (U+FFFD) — и клиент прислал ровно то, что
    // показал листинг. Поэтому сравниваем и точно, и «по форме»: считаем
    // U+FFFD за джокер, чтобы путь совпал даже при частичной потере.
    const fuzzyEq = (a, b) => {
      if (a === b) return true;
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] === b[i]) continue;
        if (a[i] === '\uFFFD' || b[i] === '\uFFFD') continue;
        return false;
      }
      return true;
    };
    // ── Индекс считаем по ФАЙЛАМ, не по всем записям (16.11.2026) ────────
    // Раньше `idx = paths.indexOf(wantedPath)` считался по полному списку
    // листинга, где есть и папки, а файлы после переименования лежат
    // плоским списком — индексы разъезжались, и вместо PDF открывался ZIP
    // (`asgard_6.zip`).
    //
    // 18.11.2026: папки исключаются по `Attributes = D`, а не только по
    // слэшу на конце — 7z пишет «Path = Ведомости дефектов» без слэша.
    const filePaths = paths.filter((p) => !isDirPath(p));
    let idx = filePaths.indexOf(wanted);
    if (idx < 0) idx = filePaths.findIndex((p) => fuzzyEq(p, wanted));
    // ── Никакого «взять первый попавшийся» (дефект 18.11.2026) ───────────
    // Раньше при ненайденном пути стояло `idx = 0`: пользователь получал
    // ПЕРВЫЙ файл архива. На «Ведомости дефектов.7z» (тендер 2170) — это
    // `17-105.01.00.СБ(v1).tif`, а листинг падал с 415 «Cannot open the file
    // as archive». Лучше честный отказ: фронт покажет ошибку, а не подменит
    // документ.
    if (idx < 0) {
      await rmrf(dir);
      return { ok: false, code: 404, error: 'файл «' + wantedPath + '» не найден в архиве' };
    }

    // Распаковываем всё: точечно по битому имени 7z не находит.
    await execFileAsync('7z', ['x', '-y', '-o' + dir, absArchive], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120000
    });

    // ── Переименовываем файлы на ФС, пока не трогаем Node (16.11.2026) ────
    // Node не может открыть файл с именем из U+FFFD: readdir его видит,
    // а access/stat дают ENOENT. Это не наша ошибка — так работает
    // связка «байты в UTF-8». Поэтому имена меняем СИСТЕМНОЙ командой:
    // `find … -exec mv` работает с байтами напрямую.
    //
    // После переименования в f1.ext, f2.ext… файлы становятся доступны
    // Node, и предпросмотр открывает их. Порядок сохраняется — он совпадает
    // с листингом, который видел пользователь.
    let files = [];
    try {
      // Переименовываем системным bash-скриптом (Node не открывает файлы
      // с именами из U+FFFD). Скрипт нумерует файлы в порядке `find`
      // (он совпадает с порядком листинга 7z), результат — asgard_1..N.
      await execFileAsync('/usr/local/bin/preview_flatten.sh', [dir], {
        timeout: 60000, maxBuffer: 8 * 1024 * 1024
      }).catch(() => {});
      const fr = await execFileAsync('find', [dir, '-maxdepth', '1', '-type', 'f', '-name', 'asgard_*'], {
        maxBuffer: 8 * 1024 * 1024, timeout: 30000
      });
      files = String(fr.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
      // Сортируем ЧИСЛОВО: asgard_2.pdf должен идти перед asgard_10.zip,
      // а не после (строковая сортировка ставит «10» раньше «2»).
      files.sort((a, b) => {
        const na = Number((a.match(/asgard_(\d+)/) || [])[1] || 0);
        const nb = Number((b.match(/asgard_(\d+)/) || [])[1] || 0);
        return na - nb;
      });
    } catch (_) { files = []; }

    if (!files.length) {
      // Фолбэк: имена без потерь (обычный RAR/7z) — работают напрямую.
      try {
        const fr = await execFileAsync('find', [dir, '-type', 'f'], {
          maxBuffer: 8 * 1024 * 1024, timeout: 30000
        });
        files = String(fr.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
        files.sort();
      } catch (_) { files = []; }
    }
    // ── Кросс-платформенный фолбэк (18.11.2026) ──────────────────────────
    // Выше используются Linux-утилиты (`preview_flatten.sh`, `find`): они
    // есть на проде, но не на Windows/в dev-окружении. Если список пуст —
    // собираем файлы средствами Node, иначе логика извлечения вообще не
    // проверяема вне прода (и молча отдаёт «архив пуст»).
    if (!files.length) {
      try {
        const walk = async (root) => {
          const out = [];
          const entries = await fsp.readdir(root, { withFileTypes: true });
          for (const ent of entries) {
            const full = path.join(root, ent.name);
            if (ent.isDirectory()) out.push(...await walk(full));
            else if (ent.isFile()) out.push(full);
          }
          return out;
        };
        files = await walk(dir);
        files.sort();
      } catch (_) { files = []; }
    }
    if (!files.length) return { ok: false, error: 'архив пуст' };

    // ── Сопоставление по РАЗМЕРУ, не по индексу (дефект 16.11.2026) ──────
    // `find` обходит файлы в порядке inode, а листинг 7z — в порядке
    // архива. Номера расходятся: PDF был пятым в листинге, а после
    // переименования стал `asgard_2.pdf`. Из-за этого вместо PDF
    // открывался ZIP (`asgard_6.zip`) и OCR падал с «Invalid PDF structure».
    //
    // Размер файла — устойчивый признак: он одинаков и в листинге, и на
    // диске. Сопоставляем по нему, при равенстве — по расширению.
    let wantedSize = 0;
    let wantedExt = path.extname(wantedPath).toLowerCase();
    for (const line of listing.split(/\r?\n/)) {
      // Ищем блок нужного файла в -slt выводе
      const cur = line.match(/^(Path|Size) = (.*)$/);
      if (!cur) continue;
      if (cur[1] === 'Path' && cur[2] === wantedPath) {
        // Следующая строка Size относится к нему
        const after = listing.slice(listing.indexOf(line) + line.length);
        const sm = after.match(/\nSize = (\d+)/);
        if (sm) wantedSize = Number(sm[1]) || 0;
      }
    }

    let target = null;
    if (wantedSize > 0) {
      const bySize = files.filter((f) => {
        try { return fs.statSync(f).size === wantedSize; } catch (_) { return false; }
      });
      if (bySize.length === 1) target = bySize[0];
      else if (bySize.length > 1) {
        // Уточняем расширением.
        const byExt = bySize.find((f) => path.extname(f).toLowerCase() === wantedExt);
        target = byExt || bySize[0];
      }
    }
    if (!target) {
      // Фолбэк: по расширению, если размеров не нашли.
      if (wantedExt) {
        const byExt = files.filter((f) => path.extname(f).toLowerCase() === wantedExt);
        if (byExt.length) target = byExt[0];
      }
    }
    if (!target) target = files[Math.min(idx, files.length - 1)];
    const stat = await fsp.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) {
      await rmrf(dir);
      return { ok: false, error: 'файл не найден после распаковки' };
    }
    if (stat.size > LIMITS.innerFileMaxBytes) {
      await rmrf(dir);
      return { ok: false, error: 'файл внутри архива слишком большой для предпросмотра' };
    }
    return { ok: true, filePath: target, cleanDir: dir, size: stat.size, name: path.basename(target) };
  } catch (e) {
    await rmrf(dir);
    return { ok: false, error: 'не удалось извлечь: ' + ((e && e.message) || '?') };
  }
}

/**
 * TIFF → PNG.
 *
 * Браузеры TIFF не показывают (кроме Safari и то частично). У нас на проде
 * стоит ImageMagick (`convert`) он идёт с пакетом; если его нет — пробуем
 * `tiff2png`. Ошибку возвращаем честно, а не пустую картинку.
 */
async function tiffToPng(absPath) {
  const dir = await tmpDir();
  const out = path.join(dir, 'preview.png');

  /* ── Скобки в имени — оператор ImageMagick (дефект 18.11.2026) ──────────
     Скан из архива тендера 2170 называется `17-105.01.00.СБ(v1).tif`.
     В CLI ImageMagick `(` и `)` — группировка кадров, поэтому имя
     разбиралось как список: `-quality 88` уезжал в «файл 88», конвертер
     ругался `unable to open image '88'` и возвращал код 1 — при том что
     PNG по основному кадру УСПЕВАЛ создаться. Отсюда ложное «нет
     ImageMagick на сервере».

     Копируем во временное имя без скобок и кавычек: путь становится
     безопасным для CLI при любом исходном названии. */
  const safeSrc = path.join(dir, 'src' + (path.extname(absPath) || '.tif'));
  try {
    await fsp.copyFile(absPath, safeSrc);
  } catch (_) {
    /* не смогли скопировать — пробуем исходный путь как раньше */
  }
  const srcForConv = (await fsp.stat(safeSrc).catch(() => null)) ? safeSrc : absPath;

  const attempts = [
    ['convert', [srcForConv + '[0]', '-resize', '2200x2200>', '-quality', '88', out]],
    // D-589: запасная форма `-define jpeg:quality` — не спотыкается об посторонний
    // файл `-quality` в рабочем каталоге (инцидент 26.12.2026).
    ['convert', [srcForConv + '[0]', '-resize', '2200x2200>', '-define', 'jpeg:quality=88', out]],
    ['magick', [srcForConv + '[0]', '-resize', '2200x2200>', '-quality', '88', out]],
    ['tiff2png', ['-o', out, srcForConv]]
  ];
  let lastErr = '';
  for (const [bin, args] of attempts) {
    try {
      // D-589: нейтральный cwd, чтобы ImageMagick не читал файлы-артефакты
      // из корня приложения (/var/www/asgard-crm) вместо своих аргументов.
      await execFileAsync(bin, args, { timeout: 60000, maxBuffer: 8 * 1024 * 1024, cwd: dir });
    } catch (e) {
      /* ── Код возврата ≠ результат (дефект 18.11.2026) ───────────────────
         ImageMagick на нестандартных тегах скана пишет WARNING в stderr и
         завершается с кодом 1, хотя PNG готов и валиден. Раньше мы смотрели
         только на исключение — и объявляли «нет ImageMagick», имея файл на
         диске. Проверяем РЕЗУЛЬТАТ: если out существует и непустой — успех. */
      lastErr = String((e && (e.code === 'ENOENT' ? 'нет бинаря ' + bin : (e.stderr || e.message))) || '?');
    }
    const st = await fsp.stat(out).catch(() => null);
    if (st && st.size > 0) {
      return { ok: true, buffer: await fsp.readFile(out), cleanDir: dir, mime: 'image/png' };
    }
  }
  await rmrf(dir);
  return {
    ok: false,
    error: 'TIF не удалось преобразовать: ' + (lastErr ? lastErr.slice(0, 200) : 'конвертер не создал PNG')
  };
}

/** Текст из Word. mammoth читает docx; .doc старый — отдаём как есть. */
async function docxText(absPath) {
  try {
    const mammoth = require('mammoth');
    const r = await mammoth.extractRawText({ path: absPath });
    const t = String(r.value || '').trim();
    return {
      ok: true,
      text: t.slice(0, LIMITS.textMaxChars),
      truncated: t.length > LIMITS.textMaxChars
    };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать Word: ' + e.message };
  }
}

/** Таблица из Excel: все листы, но с ограничением строк и колонок. */
async function xlsxSheets(absPath) {
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.readFile(absPath, { cellDates: true });
    const out = [];
    for (const name of wb.SheetNames.slice(0, 12)) {
      const ws = wb.Sheets[name];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
      const clipped = rows.slice(0, LIMITS.xlsxMaxRows)
        .map((r) => (Array.isArray(r) ? r.slice(0, LIMITS.xlsxMaxCols) : [r]));
      out.push({
        name,
        rows: clipped,
        total_rows: rows.length,
        truncated: rows.length > LIMITS.xlsxMaxRows
      });
    }
    return { ok: true, sheets: out };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать Excel: ' + e.message };
  }
}

/** Текст из PDF (слой текста; при его отсутствии — null). */
async function pdfText(absPath) {
  try {
    const pdfParse = require('pdf-parse');
    const d = await pdfParse(await fsp.readFile(absPath));
    const t = String(d.text || '').trim();
    // ── Скан без текстового слоя (дефект 16.11.2026, Апатит) ──────────────
    // В архиве 1741 из 14 PDF у многих `/Font 0` — это сканы: 3 страницы,
    // 0 символов. Предпросмотр показывал пустоту, хотя документ читаемый.
    // Прогоняем OCR через tesseract (он на проде есть).
    if (t.length < 40) {
      try {
        const ocr = require('./pdf-ocr');
        const r = await ocr.ocrPdfPath(absPath, path.basename(absPath), { dpi: 150, maxPages: 12 });
        const ot = String((r && (r.text || r.ocr_text)) || '').trim();
        if (ot.length > 20) {
          return {
            ok: true,
            pages: d.numpages || 0,
            text: ot.slice(0, LIMITS.textMaxChars),
            truncated: ot.length > LIMITS.textMaxChars,
            ocr: true
          };
        }
      } catch (_) { /* OCR недоступен — отдаём как есть */ }
    }
    return {
      ok: t.length > 0,
      pages: d.numpages || 0,
      text: t.slice(0, LIMITS.textMaxChars),
      truncated: t.length > LIMITS.textMaxChars
    };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать PDF: ' + e.message };
  }
}

/**
 * Текст из RTF.
 *
 * RTF — простой размеченный текст: управляющие слова `\word`, группы `{…}`,
 * юникод `\uNNNN?`. Полноценный парсер здесь не нужен — надо показать
 * читаемый текст, а не воспроизвести вёрстку.
 */
async function rtfText(absPath) {
  try {
    const raw = await fsp.readFile(absPath, 'latin1');
    let s = raw;

    // ── Порядок важен: СНАЧАЛА hex-эскейпы, ПОТОМ группы (дефект 16.11.2026) ─
    // Файл Апатита объявлен `\ansicpg1251`, и русский текст в нём записан
    // hex-парами `\'d0\'e0\'e1\'ee\'f2\'e0`. Если удалять группы раньше,
    // очистка съедает и hex, и остаётся пусто.
    //
    // Декодируем hex в САМОМ НАЧАЛЕ, пока структура цела.
    const hexRe = /\\'([0-9a-fA-F]{2})/g;
    // ВАЖНО: не вызывать hexRe.test() — он сдвигает lastIndex глобального
    // regex, и следующая итерация начинается не с нуля. Проверяем наличие
    // простым search, а сам разбор ведём свежим регексом.
    if (s.search(/\\'[0-9a-fA-F]{2}/) >= 0) {
      const parts = [];
      let last = 0;
      let m;
      const run = [];      // последовательность байт
      const flushRun = () => {
        if (!run.length) return;
        let dec = '';
        try {
          const iconv = require('iconv-lite');
          dec = iconv.decode(Buffer.from(run), 'win1251');
        } catch (_) { dec = Buffer.from(run).toString('utf8'); }
        parts.push(dec);
        run.length = 0;
      };
      hexRe.lastIndex = 0;
      while ((m = hexRe.exec(s)) !== null) {
        const between = s.slice(last, m.index);
        flushRun();
        parts.push(between);
        run.push(parseInt(m[1], 16));
        last = m.index + m[0].length;
      }
      flushRun();
      parts.push(s.slice(last));
      s = parts.join('');
    }

    // ── Группы служебных таблиц — целиком, с учётом вложенности ───────────
    const dropGroup = (src, marker) => {
      let res = src;
      let guard = 0;
      while (guard < 300) {
        const at = res.indexOf(marker);
        if (at < 0) break;
        // `{` должна стоять ВПЛОТНУЮ перед маркером (допускаем `\*`).
        // Раньше искалась любая `{` назад — и для `{\rtf1…{\fonttbl…}`
        // это оказывалась скобка ВСЕГО документа. Группа съедала файл
        // целиком, и текст выходил пустым.
        let start = at - 1;
        while (start >= 0 && /\s/.test(res[start])) start -= 1;
        // Пропускаем `\*` перед маркером: `{\*\generator …}`.
        if (res.slice(Math.max(0, start - 1), start + 1) === '\\*') start -= 1;
        if (start < 0 || res[start] !== '{') {
          // Маркер без своей группы — просто вырезаем слово.
          res = res.slice(0, at) + ' ' + res.slice(at + marker.length);
          guard += 1;
          continue;
        }
        let depth = 0;
        let end = start;
        for (; end < res.length; end += 1) {
          if (res[end] === '{') depth += 1;
          else if (res[end] === '}') {
            depth -= 1;
            if (depth <= 0) { end += 1; break; }
          }
        }
        res = res.slice(0, start) + ' ' + res.slice(end);
        guard += 1;
      }
      return res;
    };
    for (const marker of ['\\fonttbl', '\\colortbl', '\\stylesheet', '\\info',
      '\\pict', '\\object', '\\header', '\\footer', '\\listtable', '\\listoverridetable',
      '\\rsidtbl', '\\generator', '\\themedata', '\\datastore', '\\latentstyles',
      '\\pgptbl', '\\pnseclvl']) {
      s = dropGroup(s, marker);
    }
    // Юникод: \u1234? → символ (RTF считает в знаковых 16-бит).
    s = s.replace(/\\u(-?\d+)\??/g, (_, n) => {
      const code = Number(n);
      return String.fromCharCode(code < 0 ? code + 65536 : code);
    });
    // Переводы строк и табуляции.
    s = s.replace(/\\par[d]?\b/g, '\n').replace(/\\line\b/g, '\n').replace(/\\tab\b/g, '\t');
    // Остальные управляющие слова — выкидываем, скобки — тоже.
    s = s.replace(/\\[a-zA-Z]+-?\d*\s?/g, ' ').replace(/[{}]/g, '');
    // Остатки управляющих символов RTF: `\*`, одиночные `\`, `y284`-хвосты
    // от палитры и списков (`{\*\pn …}`), неразрывные пробелы.
    s = s.replace(/\\\*/g, ' ').replace(/\\/g, ' ');
    s = s.replace(/\by\d{2,4}\b/g, ' ');
    s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
    s = s.replace(/[ \t]{2,}/g, ' ').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return {
      ok: s.length > 0,
      text: s.slice(0, LIMITS.textMaxChars),
      truncated: s.length > LIMITS.textMaxChars
    };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать RTF: ' + e.message };
  }
}

/** OpenDocument (.odt/.ods/.odp) — это zip с content.xml. */
async function odfText(absPath) {
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(absPath);
    const entry = zip.getEntry('content.xml');
    if (!entry) return { ok: false, error: 'в файле нет content.xml' };
    let xml = zip.readAsText(entry, 'utf8');
    // Текст в <text:p> и <text:h>. Перенос абзаца — по закрытию тега.
    xml = xml.replace(/<text:(p|h)[^>]*>/g, '\n').replace(/<[^>]+>/g, '');
    xml = xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
    const t = xml.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return { ok: t.length > 0, text: t.slice(0, LIMITS.textMaxChars), truncated: t.length > LIMITS.textMaxChars };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать ODF: ' + e.message };
  }
}

/** Презентация .pptx — текст по слайдам. */
async function pptxText(absPath) {
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(absPath);
    const slides = zip.getEntries()
      .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
      .sort((a, b) => {
        const na = Number((a.entryName.match(/slide(\d+)/) || [])[1] || 0);
        const nb = Number((b.entryName.match(/slide(\d+)/) || [])[1] || 0);
        return na - nb;
      });
    if (!slides.length) return { ok: false, error: 'слайдов не найдено' };
    const parts = [];
    slides.forEach((e, i) => {
      let xml = zip.readAsText(e, 'utf8');
      // Текст лежит в <a:t>…</a:t>.
      const texts = [];
      xml.replace(/<a:t>([\s\S]*?)<\/a:t>/g, (_, t) => {
        const clean = String(t)
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
          .trim();
        if (clean) texts.push(clean);
        return '';
      });
      if (texts.length) parts.push('— Слайд ' + (i + 1) + ' —\n' + texts.join('\n'));
    });
    const t = parts.join('\n\n');
    return { ok: t.length > 0, text: t.slice(0, LIMITS.textMaxChars), truncated: t.length > LIMITS.textMaxChars };
  } catch (e) {
    return { ok: false, error: 'не удалось прочитать презентацию: ' + e.message };
  }
}

/**
 * НАСТОЯЩИЙ предпросмотр Word/Excel: документ → PDF через LibreOffice.
 *
 * ── Зачем (06.12.2026, заказчик) ────────────────────────────────────────────
 * «предпросмотр эксель или ворд показывает просто текст, а не таблицу…
 * выглядит не как настоящий документ. Ворд — как блокнот, Excel — как сырая
 * таблица».
 *
 * До этого превью собиралось из ИЗВЛЕЧЁННЫХ данных: `mammoth.extractRawText`
 * (плоский текст без абзацев, таблиц и реквизитов) и `sheet_to_json` (голая
 * сетка без ширины колонок, объединённых ячеек, заливки, шрифтов). Вёрстка
 * документа при этом терялась целиком.
 *
 * Теперь сначала пробуем LibreOffice (на проде 24.2.7.2): он конвертирует
 * файл в PDF, сохраняя ровно то, что человек увидел бы в Word/Excel.
 * Клиент показывает этот PDF во встроенном просмотрщике браузера.
 * Извлечённый текст/таблица остаются фолбэком: если LibreOffice недоступен
 * (локальный Windows без него) или файл битый, лучше выжимка, чем пустота.
 *
 * Безопасность запуска (профиль, группа процессов, добивание сирот) —
 * целиком на `services/libreoffice.js`: там разобран инцидент 28–29.11.2026,
 * когда 195 осиротевших soffice съели память прода.
 *
 * @param {string} absPath — файл на диске
 * @param {string} [fileName] — исходное имя (для расширения)
 * @returns {Promise<{ok:true, pdf:Buffer, pages:number}|{ok:false, error:string}>}
 */
async function officeToPdf(absPath, fileName) {
  let lo = null;
  try { lo = require('./libreoffice'); } catch (_) {
    return { ok: false, error: 'нет модуля libreoffice' };
  }
  const bin = lo.findBinarySync();
  if (!bin) return { ok: false, error: 'libreoffice не найден' };

  const ext = path.extname(String(fileName || absPath || '')).toLowerCase();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tprev-'));
  const profile = path.join(tmpDir, 'prof');
  await fsp.mkdir(profile, { recursive: true });
  try {
    // LibreOffice определяет формат по содержимому — расширение нужно только
    // чтобы он не ругался «unknown» на имени временного файла.
    const src = path.join(tmpDir, 'in' + (ext || '.bin'));
    await fsp.copyFile(absPath, src);

    const r = lo.runSofficeSync(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', 'pdf',
      '--outdir', tmpDir, src,
    ], { timeoutMs: 60000, sweepMarker: profile });

    if (r.error || r.status !== 0) {
      return { ok: false, error: 'soffice: ' + String(r.stderr || r.error || r.status).slice(0, 200) };
    }
    const made = (await fsp.readdir(tmpDir)).find((f) => f.toLowerCase().endsWith('.pdf'));
    if (!made) return { ok: false, error: 'soffice не создал PDF' };

    const pdf = await fsp.readFile(path.join(tmpDir, made));
    if (!pdf.length) return { ok: false, error: 'PDF пустой' };
    // Число страниц. Regex по словарю PDF ненадёжен: LibreOffice пишет
    // `/Type /Page` с разными пробелами и вставляет служебные объекты —
    // на реальном файле (6 страниц) насчиталось 28. Поэтому спрашиваем
    // pdfinfo (poppler), а при его отсутствии честно отдаём 1.
    let pages = 1;
    try {
      const out = await execFileAsync('pdfinfo', [path.join(tmpDir, made)], { timeout: 5000 });
      const m = /^Pages:\s+(\d+)/m.exec(String(out.stdout || ''));
      if (m) pages = Math.max(1, parseInt(m[1], 10));
    } catch (_) { /* pdfinfo недоступен — пусть будет 1, не врём числом */ }
    return { ok: true, pdf, pages };
  } catch (e) {
    return { ok: false, error: 'рендер упал: ' + (e && e.message) };
  } finally {
    try { lo.sweepByMarker(profile); } catch (_) { /* уже добит */ }
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (_) { /* tmp */ }
  }
}

/** Текст из txt/csv — с определением кодировки UTF-8 и windows-1251. */
async function plainText(absPath) {
  const buf = await fsp.readFile(absPath);
  let t = buf.toString('utf8');
  // Признак битой UTF-8: много U+FFFD → вероятно cp1251.
  const bad = (t.match(/\uFFFD/g) || []).length;
  if (bad > 3) {
    try {
      const iconv = require('iconv-lite');
      t = iconv.decode(buf, 'win1251');
    } catch (_) { /* остаётся utf8 */ }
  }
  return { ok: true, text: t.slice(0, LIMITS.textMaxChars), truncated: t.length > LIMITS.textMaxChars };
}

module.exports = {
  LIMITS,
  kindOf,
  sniffKind,
  extOf,
  safeInnerPath,
  listArchive,
  isArchiveDir,
  extractOne,
  tiffToPng,
  docxText,
  xlsxSheets,
  pdfText,
  rtfText,
  odfText,
  pptxText,
  plainText,
  officeToPdf,
  rmrf
};
