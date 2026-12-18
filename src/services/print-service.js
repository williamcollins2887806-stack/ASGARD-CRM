'use strict';

/**
 * ASGARD CRM — печать файлов на офисный принтер (Canon MF750C).
 *
 * ── Как устроено ─────────────────────────────────────────────────────────
 * Прод-сервер видит офисную сеть через туннель tun0 (192.168.22.0/24), на нём
 * поднят CUPS с driverless-очередью `CanonMF750C` (ipp://192.168.22.72:631/ipp/print).
 * Принтер по IPP НЕ принимает PDF (только octet-stream / urf / pwg-raster / jpeg),
 * поэтому PDF растеризует сам CUPS (фильтр pdftopdf → urftopdf → ipp backend).
 *
 * Сервер получает байты файла не с диска напрямую: мобильная кнопка шлёт URL
 * ровно тот же, что и «Скачать» (/api/files/download/..., /api/shared-drive/...,
 * /api/doc-registry/.../letter-file и т.д.). Роут print.js забирает его через
 * fastify.inject() с JWT пользователя — права проверяются там же, где при
 * скачивании, и никаких новых обходов авторизации не появляется.
 *
 * ── Что делает этот модуль ───────────────────────────────────────────────
 *  - нормализация в PDF: PDF как есть; DOCX/DOC/RTF/ODT/XLSX/XLS/ODS/PPTX → LibreOffice
 *    (единый безопасный запуск libreoffice.js: уникальный профиль + зачистка сирот);
 *    изображения → PDF через ImageMagick; TXT/CSV/MD → pdfkit с DejaVuSans (кириллица);
 *  - отправка в CUPS: `lp -d <queue> -t <title> -n <copies> [-o sides=...]`, разбор
 *    «request id is <queue>-N»;
 *  - статус: `lpstat -W all -o <queue>` + `lpstat -W completed -o <queue>`;
 *  - отмена: `cancel <queue>-N`.
 *
 * Модуль не знает про HTTP: принимает db (pg-pool / fastify.db) и работает с
 * очередью через подпроцессы. Все внешние команды запускаются с таймаутом,
 * без shell-строки (массив аргументов), имена принтера/файла вычищаются.
 */

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_PRINTER = process.env.PRINT_DEFAULT_PRINTER || 'CanonMF750C';
const MAX_FILE_BYTES = Number(process.env.PRINT_MAX_FILE_BYTES || 50 * 1024 * 1024);
const MAX_PAGES = Number(process.env.PRINT_MAX_PAGES || 200);

const OFFICE_EXT = new Set([
  '.doc', '.docx', '.rtf', '.odt', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp',
]);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tif', '.tiff']);
const TEXT_EXT = new Set(['.txt', '.csv', '.md', '.log', '.json', '.xml', '.html', '.htm']);

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

/** Безопасное имя для `lp -t` / логов: без управляющих символов, не длиннее 120. */
function safeTitle(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** Имя очереди CUPS: только [A-Za-z0-9_.-], не длиннее 63 (как в lpadmin). */
function safeQueue(s) {
  const v = String(s || '').trim();
  return /^[A-Za-z0-9_.-]{1,63}$/.test(v) ? v : null;
}

function run(cmd, args, opts = {}) {
  const timeout = opts.timeoutMs || 60000;
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          status: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? String(err.message || err) : '',
          timedOut: !!(err && err.killed),
        });
      });
    } catch (e) {
      resolve({ ok: false, status: 1, stdout: '', stderr: '', error: String(e && e.message || e) });
    }
  });
}

function hasBin(cmd) {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    execFile(finder, [cmd], { timeout: 4000 }, (err) => resolve(!err));
  });
}

/** Проверка, что CUPS-биндинги на месте (иначе честная ошибка, а не 500). */
let _binsReady = null;
async function binsReady() {
  if (_binsReady !== null) return _binsReady;
  if (process.platform === 'win32') { _binsReady = false; return false; }
  const [lp, lpstat, cancel] = await Promise.all([
    hasBin('lp'), hasBin('lpstat'), hasBin('cancel'),
  ]);
  _binsReady = lp && lpstat && cancel;
  return _binsReady;
}

/**
 * Сведения об очередях CUPS: `lpstat -p` → [{ name, state, accepting, since }].
 * Пустой массив = CUPS недоступен или очередей нет (не бросаем — UI покажет).
 */
async function listPrinters(db) {
  const ready = await binsReady();
  if (!ready) return [];
  const r = await run('lpstat', ['-p'], { timeoutMs: 8000 });
  if (!r.ok && !r.stdout) return [];
  const queues = [];
  const re = /^printer\s+(\S+)\s+is\s+(\S+?)\.?\s*(.*)$/gmi;
  let m;
  while ((m = re.exec(r.stdout))) {
    const rest = String(m[3] || '');
    queues.push({
      name: m[1],
      state: String(m[2] || '').toLowerCase(),
      accepting: !/disabled|rejecting/i.test(rest),
      since: (rest.match(/enabled since (.+)$/i) || [])[1] || '',
    });
  }
  const info = await settingsInfo(db);
  return queues.map((q) => ({
    ...q,
    title: (info.printers[q.name] && info.printers[q.name].title) || q.name,
    uri: (info.printers[q.name] && info.printers[q.name].uri) || '',
  }));
}

/** Настройки печати из settings: { defaultPrinter, printers } с env-фолбэком. */
async function settingsInfo(db) {
  const out = { defaultPrinter: DEFAULT_PRINTER, printers: {} };
  if (db && typeof db.query === 'function') {
    try {
      const { rows } = await db.query(
        `SELECT key, value_json FROM settings
          WHERE key = ANY($1::text[])`,
        [['print_default_printer', 'print_printers']]
      );
      for (const row of rows || []) {
        let v;
        try { v = typeof row.value_json === 'string' ? JSON.parse(row.value_json) : row.value_json; }
        catch (_) { v = null; }
        if (row.key === 'print_default_printer' && typeof v === 'string' && safeQueue(v)) out.defaultPrinter = v;
        if (row.key === 'print_printers' && v && typeof v === 'object') out.printers = v;
      }
    } catch (_) { /* settings ещё нет (до миграции) — работаем с дефолтом */ }
  }
  return out;
}

/** Абсолютный путь к шрифту DejaVuSans (кириллица в pdfkit). */
function fontPath(bold) {
  const name = bold ? 'DejaVuSans-Bold.ttf' : 'DejaVuSans.ttf';
  const candidates = [
    path.join(process.cwd(), 'public', 'assets', 'fonts', name),
    path.join(__dirname, '..', '..', 'public', 'assets', 'fonts', name),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* next */ }
  }
  return null;
}

/** TXT/CSV/MD → PDF (A4, кириллица через DejaVuSans). */
async function textToPdf(buffer, title) {
  const PDFDocument = require('pdfkit');
  const body = buffer.toString('utf8').slice(0, 400000); // ~400 тыс. символов достаточно
  const regular = fontPath(false);
  const bold = fontPath(true);
  if (!regular) throw httpError(500, 'На сервере нет шрифта DejaVuSans — кириллицу в PDF собрать нечем');
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margins: { top: 36, bottom: 36, left: 40, right: 40 } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('R', regular);
      if (bold) doc.registerFont('B', bold);
      const head = safeTitle(title);
      if (head) {
        doc.font(bold ? 'B' : 'R').fontSize(12).text(head, { width: 515 });
        doc.moveDown(0.6);
      }
      doc.font('R').fontSize(10);
      for (const line of body.split(/\r?\n/)) {
        doc.text(line || ' ', { width: 515, lineGap: 2 });
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

/** Изображение → PDF (A4-страница, вписано с сохранением пропорций). */
async function imageToPdf(srcPath, ext, tmpDir) {
  // try1: ImageMagick convert <img> <out>.pdf (поддерживает tif/tiff и пр.)
  const outPdf = path.join(tmpDir, 'image.pdf');
  let r = await run('convert', [srcPath, '-auto-orient', '-resize', '2400x2400>', '-quality', '92', outPdf], { timeoutMs: 60000 });
  if (r.ok && fs.existsSync(outPdf) && fs.statSync(outPdf).size > 0) {
    return await fsp.readFile(outPdf);
  }
  // try2: img2pdf (если convert политикой запрещён для PDF)
  const img2pdf = path.join(tmpDir, 'image2.pdf');
  r = await run('img2pdf', [srcPath, '-o', img2pdf], { timeoutMs: 60000 });
  if (r.ok && fs.existsSync(img2pdf) && fs.statSync(img2pdf).size > 0) {
    return await fsp.readFile(img2pdf);
  }
  throw httpError(500, `Не удалось преобразовать изображение (${ext}) в PDF`);
}

/** Офисный документ → PDF через LibreOffice (единый безопасный запуск). */
async function officeToPdf(srcPath, ext, tmpDir) {
  let lo;
  try { lo = require('./libreoffice'); } catch (_) { lo = null; }
  const bin = lo && lo.findBinarySync();
  if (!bin) throw httpError(500, 'На сервере нет LibreOffice — документ Office в PDF не собрать');
  const profile = path.join(tmpDir, 'lo-prof');
  fs.mkdirSync(profile, { recursive: true });
  const src = path.join(tmpDir, 'input' + (ext || '.bin'));
  fs.copyFileSync(srcPath, src);
  try {
    const r = await lo.runSoffice(bin, [
      ...lo.baseArgs(profile),
      '--convert-to', 'pdf',
      '--outdir', tmpDir,
      src,
    ], { timeoutMs: 120000, sweepMarker: profile });
    const made = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.pdf'));
    if (r.error || r.status !== 0 || !made) {
      throw httpError(500, `LibreOffice не смог собрать PDF из ${ext}: ${String(r.stderr || r.error || '').slice(0, 200)}`);
    }
    return await fsp.readFile(path.join(tmpDir, made));
  } finally {
    try { lo.sweepByMarker(profile); } catch (_) { /* уже */}
  }
}

/** Ограничение числа страниц: считает pdftoppm/pdftocairo? Проще — pdf-parse не нужен,
 *  проверяем через pdftoppm -l? Нет: `pdfinfo` может отсутствовать. Используем gs
 *  для подсчёта страниц (PDF → -dNODISPLAY -c "(file) (r) file runpdfbegin pdfpagecount = quit"). */
async function countPdfPages(pdfPath) {
  try {
    const r = await run('gs', [
      '-q', '-dNODISPLAY', '-dNOSAFER', '-sPDFname=' + pdfPath,
      '-c', 'PDFname (r) file runpdfbegin pdfpagecount = quit',
    ], { timeoutMs: 15000 });
    const m = String(r.stdout || '').trim().match(/^(\d+)/);
    return m ? Number(m[1]) : 0;
  } catch (_) { return 0; }
}

/**
 * Привести любой вход к PDF.
 *
 * Формат определяем по СИГНАТУРЕ содержимого, а не по имени файла: на фронте
 * (Contracts.jsx и т.п.) имя может прийти с расширением .pdf для DOCX-файла,
 * и раньше `ext === '.pdf'` побеждал в `||` — DOCX уходил в CUPS как PDF.
 * Порядок: %PDF- → PDF; PK\x03\x04 → Office (zip-контейнер) или xlsx/docx;
 * картинки — по MIME/расширению/магии; иначе Office по расширению/MIME; текст.
 *
 * @param {Buffer} buffer
 * @param {string} fileName
 * @param {string} [mime]
 * @param {{title?:string}} [opts]
 * @returns {Promise<{buffer:Buffer, kind:string, pages:number}>}
 */
async function normalizeToPdf(buffer, fileName, mime, opts = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw httpError(400, 'Пустой файл — печатать нечего');
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw httpError(413, `Файл больше ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} МБ — печать недоступна`);
  }
  const ext = extOf(fileName);
  const mt = String(mime || '').toLowerCase();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'print-'));
  const sig5 = buffer.slice(0, 5).toString('latin1');
  const isPdfMagic = sig5 === '%PDF-';
  const isZipMagic = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4B; // PK
  const isImgMagic = isImageMagic(buffer);
  try {
    // 1) Настоящий PDF — по сигнатуре. Расширение .pdf без сигнатуры НЕ доверяем:
    //    иначе DOCX с именем «Договор.pdf» уйдёт на печать битым.
    if (isPdfMagic) {
      const pdfPath = path.join(tmpDir, 'in.pdf');
      await fsp.writeFile(pdfPath, buffer);
      const pages = await countPdfPages(pdfPath);
      if (pages > MAX_PAGES) throw httpError(413, `Документ больше ${MAX_PAGES} страниц — печать недоступна`);
      return { buffer, kind: 'pdf', pages };
    }
    // 2) Архив/офисный zip (DOCX/XLSX/PPTX/ODT) — по сигнатуре PK.
    if (isZipMagic) {
      const zipExt = OFFICE_EXT.has(ext) ? ext : (mt.includes('word') ? '.docx' : mt.includes('sheet') || mt.includes('excel') ? '.xlsx' : '.docx');
      const srcPath = path.join(tmpDir, 'office' + zipExt);
      await fsp.writeFile(srcPath, buffer);
      const pdf = await officeToPdf(srcPath, zipExt, tmpDir);
      const pdfPath = path.join(tmpDir, 'out.pdf');
      await fsp.writeFile(pdfPath, pdf);
      return { buffer: pdf, kind: 'office', pages: await countPdfPages(pdfPath) };
    }
    // 3) Старый бинарный Office (.doc/.xls/.ppt, OLE2 D0CF11E0) — по расширению/MIME.
    if (OFFICE_EXT.has(ext) || mt.includes('msword') || mt.includes('excel') || mt.includes('officedocument')) {
      const srcPath = path.join(tmpDir, 'office' + (ext || '.doc'));
      await fsp.writeFile(srcPath, buffer);
      const pdf = await officeToPdf(srcPath, ext || '.doc', tmpDir);
      const pdfPath = path.join(tmpDir, 'out.pdf');
      await fsp.writeFile(pdfPath, pdf);
      return { buffer: pdf, kind: 'office', pages: await countPdfPages(pdfPath) };
    }
    // 4) Изображения — по сигнатуре или MIME/расширению.
    if (isImgMagic || IMAGE_EXT.has(ext) || mt.startsWith('image/')) {
      const imgPath = path.join(tmpDir, 'image' + (ext || '.bin'));
      await fsp.writeFile(imgPath, buffer);
      const pdf = await imageToPdf(imgPath, ext, tmpDir);
      return { buffer: pdf, kind: 'image', pages: await countPagesFromBuffer(pdf, tmpDir) };
    }
    // 5) Текст — по расширению/MIME (последний рубеж: только если имя/MIME это подтверждают).
    if (TEXT_EXT.has(ext) || mt.startsWith('text/')) {
      const pdf = await textToPdf(buffer, opts.title || fileName);
      return { buffer: pdf, kind: 'text', pages: await countPagesFromBuffer(pdf, tmpDir) };
    }
    throw httpError(415, `Формат ${ext || mt || 'файла'} не поддерживается для печати`);
  } finally {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (_) { /* ok */ }
  }
}

/** Сигнатура распространённых изображений (PNG/JPEG/GIF/BMP/WEBP/TIFF). */
function isImageMagic(buf) {
  if (!buf || buf.length < 4) return false;
  const b = buf;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return true; // PNG
  if (b[0] === 0xFF && b[1] === 0xD8) return true; // JPEG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  if (b[0] === 0x42 && b[1] === 0x4D) return true; // BMP
  if (b[0] === 0x49 && b[1] === 0x49 && (b[2] === 0x2A || b[3] === 0x2A)) return true; // TIFF LE
  if (b[0] === 0x4D && b[1] === 0x4D && (b[2] === 0x00 || b[3] === 0x00)) return true; // TIFF BE
  if (b.length > 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

async function countPagesFromBuffer(pdfBuf, tmpDir) {
  try {
    const p = path.join(tmpDir, 'count.pdf');
    await fsp.writeFile(p, pdfBuf);
    return await countPdfPages(p);
  } catch (_) { return 0; }
}

/** Отправить PDF в CUPS. Возвращает { cupsJobId, printer, raw }. */
async function submitToCups(pdfBuffer, { printer, title, copies, duplex } = {}) {
  const ready = await binsReady();
  if (!ready) throw httpError(503, 'CUPS не доступен на сервере (нет lp/lpstat/cancel)');
  const queue = safeQueue(printer) || safeQueue(DEFAULT_PRINTER);
  if (!queue) throw httpError(500, 'Не задано имя очереди печати');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lp-'));
  const file = path.join(tmpDir, 'job.pdf');
  try {
    await fsp.writeFile(file, pdfBuffer);
    const n = Math.max(1, Math.min(20, Number(copies) || 1));
    const args = ['-d', queue, '-t', safeTitle(title) || 'ASGARD CRM', '-n', String(n)];
    if (duplex) args.push('-o', 'sides=two-sided-long-edge');
    args.push(file);
    const r = await run('lp', args, { timeoutMs: 30000 });
    if (!r.ok) {
      throw httpError(502, `CUPS не принял задание: ${(r.stderr || r.error || '').slice(0, 200)}`);
    }
    const m = String(r.stdout || '').match(/request id is\s+(\S+?)(?:\s|$)/i);
    if (!m) throw httpError(502, `CUPS не вернул id задания: ${String(r.stdout || '').slice(0, 200)}`);
    return { cupsJobId: m[1], printer: queue, raw: r.stdout.trim() };
  } finally {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (_) { /* ok */ }
  }
}

/**
 * Статусы заданий из CUPS.
 *
 * ВАЖНО (дефект найден верификатором 18.12.2026): `lpstat -W all -o` возвращает
 * и завершённые задания тоже — раньше цикл «active» ставил им `printing`, и
 * `-W completed` пропускал их (`states.has` уже true). Задание навсегда
 * оставалось `printing`, а отмена «завершённого» возвращала ok.
 *
 * Теперь: активные — только `-W not-completed -o` (в lpstat без -W `-o` тоже
 * показывает только незавершённые); завершённые — отдельно `-W completed -o`.
 * Возвращает { states: Map<id,'printing'|'done'>, ok: boolean }: ok=false, если
 * CUPS недоступен или lpstat упал — тогда вызывающий НЕ должен домысливать статус.
 */
async function cupsJobStates(printer) {
  const states = new Map();
  if (!(await binsReady())) return { states, ok: false };
  const queue = safeQueue(printer);
  const base = queue ? ['-o', queue] : ['-o'];

  const active = await run('lpstat', ['-W', 'not-completed', ...base], { timeoutMs: 10000 });
  if (active.status !== 0 && !active.stdout) return { states, ok: false };
  for (const id of parseLpstatIds(active.stdout)) states.set(id, 'printing');

  const done = await run('lpstat', ['-W', 'completed', ...base], { timeoutMs: 10000 });
  if (done.status !== 0 && !done.stdout) return { states, ok: false };
  for (const id of parseLpstatIds(done.stdout)) if (!states.has(id)) states.set(id, 'done');
  return { states, ok: true };
}

/** Отменить задание в CUPS по id вида CanonMF750C-12. */
async function cancelCupsJob(cupsJobId) {
  if (!(await binsReady())) throw httpError(503, 'CUPS не доступен на сервере');
  const id = String(cupsJobId || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,80}-\d+$/.test(id)) throw httpError(400, 'Некорректный id задания');
  const r = await run('cancel', [id], { timeoutMs: 15000 });
  if (!r.ok) throw httpError(502, `CUPS не отменил задание: ${(r.stderr || r.error || '').slice(0, 200)}`);
  return true;
}

/** HTTP-ошибка с кодом (роут ловит и отдаёт { error }). */
function httpError(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}

/**
 * Синхронизировать статусы заданий пользователя с CUPS и вернуть свежие строки.
 * Один вызов `lpstat` на запрос, не по заданию.
 */
async function refreshJobs(db, userId, limit = 20) {
  const { rows } = await db.query(
    `SELECT id, printer, title, file_name, status, cups_job_id, error_text,
            copies, duplex, pages, created_at, started_at, finished_at
       FROM print_jobs
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [userId, limit]
  );
  const activeIds = new Set();
  for (const row of rows) {
    if (row.cups_job_id && (row.status === 'queued' || row.status === 'printing')) activeIds.add(row.printer || DEFAULT_PRINTER);
  }
  if (activeIds.size) {
    const states = new Map();
    let anyOk = false;
    for (const q of activeIds) {
      const { states: m, ok } = await cupsJobStates(q);
      if (ok) anyOk = true;
      for (const [k, v] of m) states.set(k, v);
    }
    // CUPS недоступен/упал — статус не домысливаем (раньше всё помечалось done).
    if (anyOk) {
      for (const row of rows) {
        if (!row.cups_job_id) continue;
        const st = states.get(row.cups_job_id);
        const next = st === 'done' ? 'done' : st === 'printing' ? 'printing' : null;
        if (next && next !== row.status) {
          row.status = next;
          if (next === 'printing' && !row.started_at) row.started_at = new Date();
          if (next === 'done') row.finished_at = new Date();
          await db.query(
            `UPDATE print_jobs SET status = $1,
                    started_at = COALESCE(started_at, CASE WHEN $1 = 'printing' THEN NOW() ELSE started_at END),
                    finished_at = CASE WHEN $1 = 'done' THEN COALESCE(finished_at, NOW()) ELSE finished_at END
              WHERE id = $2`,
            [next, row.id]
          ).catch(() => {});
        } else if (!st && row.status === 'printing') {
          // Задание исчезло и из активных, и из completed: оно ушло из очереди
          // (успех) — но только когда CUPS реально ответил (anyOk).
          row.status = 'done';
          row.finished_at = new Date();
          await db.query(
            `UPDATE print_jobs SET status = 'done', finished_at = COALESCE(finished_at, NOW()) WHERE id = $1`,
            [row.id]
          ).catch(() => {});
        }
      }
    }
  }
  return rows;
}

/**
 * Разобрать вывод `lpstat -o` в список id заданий вида `Queue-12`.
 * Вынесено отдельно, чтобы тест мог проверить разбор без запуска CUPS.
 */
function parseLpstatIds(stdout) {
  const ids = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\S+-\d+)\s+/);
    if (m) ids.push(m[1]);
  }
  return ids;
}

module.exports = {
  DEFAULT_PRINTER,
  MAX_FILE_BYTES,
  MAX_PAGES,
  binsReady,
  listPrinters,
  settingsInfo,
  normalizeToPdf,
  submitToCups,
  cupsJobStates,
  parseLpstatIds,
  cancelCupsJob,
  refreshJobs,
  httpError,
  safeQueue,
  safeTitle,
};
