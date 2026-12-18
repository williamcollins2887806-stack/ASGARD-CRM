/**
 * Общая папка офиса (\\192.168.22.10\WorkFolder) — проводник в CRM.
 *
 * Листинг каталогов — через SMB-мост (src/services/smb-bridge.js): один SMB2
 * QUERY_DIRECTORY отдаёт имена, размеры, даты и признак папки. Это в 112 раз
 * быстрее FUSE-обхода (0.15 с против 16.8 с на 43 записях) и единственный
 * способ получить кириллицу: ядро CIFS на прод-ядре без nls_utf8 превращает
 * имена в «?», а smbnetfs на каждый файл делает отдельный stat.
 *
 * Чтение/запись файлов по-прежнему идёт через FUSE-мост (systemd asgard-share):
 * для потоковой отдачи и скачивания он удобнее, чем SMB из Python.
 *
 * Безопасность: jail через realpath (не даём выйти за корень ни «..», ни
 * абсолютным путём, ни симлинком), whitelist методов, аудит в лог.
 */
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const { pipeline } = require('stream/promises');
const smbBridge = require('../services/smb-bridge');
const driveFs = require('../services/shared-drive-fs');

const ROOT = driveFs.ROOT;

// Системный и офисный мусор — не показываем и не индексируем.
const JUNK_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '$RECYCLE.BIN', 'System Volume Information']);
const JUNK_RE = /^(~\$|\.smbdelete|\._)/;

// Расширения, которые нельзя отдавать inline: исполняемые в браузере.
const DANGEROUS_EXT = new Set([
  '.html', '.htm', '.xhtml', '.shtml', '.shtm', '.svg', '.xml', '.xsl', '.xslt',
  '.js', '.mjs', '.cjs', '.jsx', '.swf', '.hta', '.jar', '.vbs', '.wsf', '.php',
]);

const INLINE_EXT = new Set([
  '.pdf', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.txt', '.csv',
  '.mp4', '.webm', '.mp3', '.wav',
]);

const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.zip': 'application/zip',
};

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

function mimeOf(name) {
  return MIME[extOf(name)] || 'application/octet-stream';
}

function isJunk(name) {
  return JUNK_NAMES.has(name) || JUNK_RE.test(name);
}

/** Content-Disposition с поддержкой кириллицы (RFC 5987). */
function disposition(type, name) {
  const ascii = String(name || 'file').replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(String(name || 'file'));
  return `${type}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

async function routes(fastify) {
  const log = fastify.log;

  /**
   * Путь внутри корня — единая реализация в shared-drive-fs (тот же jail,
   * что у Мимира; две копии неизбежно разойдутся).
   */
  async function resolveSafe(userPath) {
    return driveFs.resolveSafe(userPath);
  }

  function httpError(code, message) {
    return driveFs.httpError(code, message);
  }

  /** Корень смонтирован? Иначе 503, а не 500. */
  /**
   * Корень смонтирован? Иначе 503, а не 500.
   * stat по FUSE — сетевой вызов, а проверка нужна на каждом запросе.
   * Держим вердикт 10 секунд: за это время монтирование не пропадёт незаметно,
   * а лишние 300 мс на каждый листинг убираются.
   */
  let mountedCache = { at: 0, ok: false };
  async function assertMounted() {
    const now = Date.now();
    if (now - mountedCache.at < 10000) {
      if (mountedCache.ok) return;
      throw httpError(503, 'Общая папка недоступна: соединение с офисом не установлено');
    }
    try {
      const st = await fs.stat(ROOT);
      if (!st.isDirectory()) throw new Error('not a directory');
      mountedCache = { at: now, ok: true };
    } catch (e) {
      mountedCache = { at: now, ok: false };
      throw httpError(503, 'Общая папка недоступна: соединение с офисом не установлено');
    }
  }

  /** Признак «из офиса» — по списку CIDR из env. */
  function isOfficeClient(request) {
    const list = String(process.env.OFFICE_CIDRS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) return false;
    const ip = String(request.ip || '').replace(/^::ffff:/, '');
    return list.some(cidr => ipInCidr(ip, cidr));
  }

  function ipInCidr(ip, cidr) {
    const [net, bitsRaw] = cidr.split('/');
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    const toNum = s => {
      const p = s.split('.').map(Number);
      if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
    };
    const a = toNum(ip), b = toNum(net);
    if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    if (bits === 0) return true;
    const mask = (0xFFFFFFFF << (32 - bits)) >>> 0;
    return ((a & mask) >>> 0) === ((b & mask) >>> 0);
  }

  /** Аудит: кто что открыл/скачал — в папке лежат кадровые и учредительные документы. */
  function audit(request, action, rel, extra) {
    const user = request.user && (request.user.id || request.user.username);
    log.info({
      audit: 'shared-drive',
      action,
      user: user || null,
      path: rel || null,
      channel: isOfficeClient(request) ? 'office' : 'remote',
      ...(extra || {}),
    }, `[shared-drive] ${action} ${rel || ''}`);
  }

  const auth = { preHandler: [fastify.authenticate] };
  // Права на запись: все рабочие роли (решение владельца 17.12.2026 —
  // в общей папке сотрудник работает как в Проводнике: загружает,
  // переименовывает, убирает в корзину). Список ролей — тот же, что в UI
  // общей папки (shared-drive.js ALL_ROLES) и у Мимира (shared-drive-fs).
  // Удаление физическое не делаем — только перенос в _crm_trash (см. /trash).
  const canWrite = (request) => driveFs.canAccessRole(request.user && request.user.role);
  // Управление индексом (переиндексация/стоп) — только ADMIN и офис-менеджер:
  // обход 255 тыс. файлов занимает ресурсы офисного канала, рядовому
  // сотруднику это не операция проводника.
  const canManageIndex = (request) => driveFs.canManageIndexRole(request.user && request.user.role);

  // Кэш листинга: один SMB-запрос и так быстрый (0.15 с), но повторный вход
  // в ту же папку не должен даже этого ждать.
  //
  // Инвалидация — по mtime каталога, НЕ по одному TTL. Проверено на живой
  // шаре: создание файла меняет mtime каталога в миллисекундах, поэтому
  // кэш промахивается сразу, как только в папке что-то изменилось.
  //
  // ИСКЛЮЧЕНИЕ: у корня смонтированной шары stat отдаёт mtime=0 (1970-01-01)
  // — smbnetfs не заполняет атрибуты точки монтирования. Для корня кэш не
  // применяем вообще, иначе он отдавал бы устаревший список бесконечно:
  // mtime всегда 0 и никогда не «изменится».
  const listCache = new Map(); // absPath -> { at, mtimeMs, payload }
  // TTL короткий: даже если mtime не изменился, через 10 с список перечитается.
  // Один SMB-запрос стоит 0.15 с, так что свежесть здесь дешевле, чем риск
  // показать устаревший список.
  const LIST_TTL_MS = 10000;
  const LIST_CACHE_MAX = 200;

  function cacheGet(key, mtimeMs) {
    // mtime=0 — признак «файловая система не дала атрибутов» (корень шары).
    // Кэшировать такое нельзя.
    if (!mtimeMs) return null;
    const hit = listCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > LIST_TTL_MS) { listCache.delete(key); return null; }
    if (hit.mtimeMs !== mtimeMs) { listCache.delete(key); return null; }
    return hit.payload;
  }

  function cacheSet(key, mtimeMs, payload) {
    if (!mtimeMs) return; // не кэшируем то, что не сможем инвалидировать
    if (listCache.size >= LIST_CACHE_MAX) {
      const oldest = listCache.keys().next().value;
      listCache.delete(oldest);
    }
    listCache.set(key, { at: Date.now(), mtimeMs, payload });
  }

  /** Сбрасывает кэш пути и всех его предков — вызывать после записи. */
  function invalidatePath(absPath) {
    listCache.delete(absPath);
    let dir = path.dirname(absPath);
    while (dir && dir.startsWith(ROOT)) {
      listCache.delete(dir);
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    // корень в кэше не держим, но на всякий случай
    listCache.delete(ROOT);
  }

  /* ── Листинг каталога ─────────────────────────────────────────────── */
  fastify.get('/list', auth, async (request, reply) => {
    await assertMounted();
    const { abs, rel } = await driveFs.resolveSafe(request.query.path || '', { skipStat: true });

    // mtime каталога для инвалидации кэша — через SMB2 (200 мс), не FUSE (3–7 с).
    const smbSt = await smbBridge.stat(rel);
    let st = null;
    if (smbSt && smbSt.exists) {
      if (!smbSt.is_dir) return reply.code(400).send({ error: 'Это не папка' });
      st = { size: smbSt.size, mtimeMs: smbSt.mtime ? Date.parse(smbSt.mtime) : 0 };
    } else if (smbSt === null) {
      // SMB не ответил — падаем на FUSE, чтобы не ломать поведение.
      try {
        st = await fs.stat(abs);
      } catch (e) {
        if (e.code === 'ENOENT') return reply.code(404).send({ error: 'Не найдено' });
        throw e;
      }
      if (!st.isDirectory()) return reply.code(400).send({ error: 'Это не папка' });
    } else {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    // Кэш по mtime каталога: повторный вход отдаётся мгновенно.
    // refresh=1 в query — принудительно пробить кэш (кнопка «Обновить»).
    const cacheKey = abs;
    const forceRefresh = String(request.query.refresh || '') === '1';
    if (forceRefresh) listCache.delete(cacheKey);
    const cached = forceRefresh ? null : cacheGet(cacheKey, st.mtimeMs);
    if (cached) {
      audit(request, 'list', rel, { cached: true });
      return { ...cached, office: isOfficeClient(request), can_write: canWrite(request), cached: true };
    }

    // Один SMB2 QUERY_DIRECTORY: имена, размеры, даты и признак папки сразу.
    // Это и есть причина, почему Windows открывает папку мгновенно, а обход
    // FUSE со stat'ом на каждый файл занимал 16.8 с на 43 записях.
    let items;
    try {
      const raw = await smbBridge.list(rel);
      items = raw.map((i) => ({
        name: i.name,
        is_dir: !!i.is_dir,
        size: i.is_dir ? null : i.size,
        mtime: i.mtime || null,
        ext: i.ext || null,
      }));
    } catch (e) {
      // D-578: SMB timeout — warn, не error (LogMonitor иначе раздувает «52 kinds»)
      log.warn({ err: e.message, path: rel }, '[shared-drive/list] SMB-мост не ответил');
      return reply.code(503).send({
        error: 'Не удалось прочитать папку',
        detail: 'Соединение с файловым сервером офиса недоступно. Повторите через минуту.',
      });
    }

    items.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name, 'ru');
    });

    audit(request, 'list', rel);
    const payload = {
      path: rel,
      parent: rel ? rel.split('/').slice(0, -1).join('/') : null,
      items,
    };
    cacheSet(cacheKey, st.mtimeMs, payload);
    return {
      ...payload,
      office: isOfficeClient(request),
      can_write: canWrite(request),
    };
  });

  /* ── Скачивание / просмотр ────────────────────────────────────────── */
  async function streamFile(request, reply, forceDownload) {
    await assertMounted();
    const { abs, rel } = await driveFs.resolveSafe(request.query.path, { skipStat: true });

    // stat через SMB2, не FUSE: smbnetfs на проде отдавал stat за 3–7 с
    // (джиттер VPN), и каждый download висел на этом. SMB2 QUERY_INFO — 200 мс.
    let st = null;
    const smbSt = await smbBridge.stat(rel);
    if (smbSt && smbSt.exists) {
      if (smbSt.is_dir) return reply.code(400).send({ error: 'Это папка, а не файл' });
      st = { size: smbSt.size, mtimeMs: smbSt.mtime ? Date.parse(smbSt.mtime) : 0 };
    } else if (smbSt && !smbSt.exists) {
      return reply.code(404).send({ error: 'Не найдено' });
    } else {
      try {
        st = await fs.stat(abs);
      } catch (e) {
        if (e.code === 'ENOENT') return reply.code(404).send({ error: 'Не найдено' });
        throw e;
      }
      if (st.isDirectory()) return reply.code(400).send({ error: 'Это папка, а не файл' });
    }

    const name = path.basename(abs);
    const ext = extOf(name);
    const dangerous = DANGEROUS_EXT.has(ext);
    const inline = !forceDownload && INLINE_EXT.has(ext) && !dangerous;

    // Range-запросы: нужны для PDF-viewer и перемотки видео
    const range = request.headers.range;
    const headers = {
      'Content-Type': dangerous ? 'text/plain; charset=utf-8' : mimeOf(name),
      'Content-Disposition': disposition(inline ? 'inline' : 'attachment', name),
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=60',
    };
    if (dangerous) {
      headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src 'none'; style-src 'none'";
    }

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        let start = m[1] === '' ? null : Number(m[1]);
        let end = m[2] === '' ? null : Number(m[2]);
        if (start === null && end !== null) {
          // последние N байт
          start = Math.max(0, st.size - end);
          end = st.size - 1;
        } else if (start !== null && end === null) {
          end = st.size - 1;
        }
        if (start === null || start >= st.size) {
          return reply.code(416).header('Content-Range', `bytes */${st.size}`).send();
        }
        end = Math.min(end, st.size - 1);
        if (end < start) end = st.size - 1;

        headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
        headers['Content-Length'] = end - start + 1;
        audit(request, forceDownload ? 'download' : 'preview', rel, { bytes: end - start + 1 });
        // Range-чтение по SMB2 (обход FUSE: smbnetfs отдавал 9 КБ/с против
        // 400 КБ/с у SMB2 — видео и перемотка не работали, 17.12.2026).
        // Если SMB-поток не стартовал (нет python/модуля) — падаем на FUSE.
        return reply.code(206).headers(headers).send(smbOrFuseStream(abs, rel, start, end - start + 1));
      }
    }

    headers['Content-Length'] = st.size;
    audit(request, forceDownload ? 'download' : 'preview', rel, { bytes: st.size });
    return reply.headers(headers).send(smbOrFuseStream(abs, rel, 0, 0));
  }

  /**
   * Поток файла: сначала SMB2 (быстро), если байты не пошли — FUSE.
   * SMB-поток — отдельный python-процесс на запрос: он не блокирует
   * общий SMB-мост, который обслуживает листинги.
   */
  function smbOrFuseStream(abs, rel, start, length) {
    const { PassThrough } = require('stream');
    const out = new PassThrough();
    let gotData = false;
    let finished = false;

    const fuseFallback = () => {
      if (finished) return;
      finished = true;
      try {
        const rs = (start || length)
          ? fsSync.createReadStream(abs, { start, end: start + length - 1 })
          : fsSync.createReadStream(abs);
        rs.on('error', () => out.end());
        rs.pipe(out);
      } catch (_) { out.end(); }
    };

    let stream;
    try {
      stream = smbBridge.stream(rel, start, length);
    } catch (_) {
      fuseFallback();
      return out;
    }
    stream.on('data', (chunk) => { gotData = true; out.write(chunk); });
    stream.on('error', () => { if (!gotData) fuseFallback(); else out.end(); });
    stream.on('end', () => {
      if (gotData) { finished = true; out.end(); }
      else fuseFallback();
    });
    return out;
  }

  fastify.get('/download', auth, (request, reply) => streamFile(request, reply, true));
  fastify.get('/preview', auth, (request, reply) => streamFile(request, reply, false));

  /* ── Просмотр Office через LibreOffice ───────────────────────────────
   * DOCX/XLSX/PPTX браузер не умеет показывать. Конвертируем в PDF через
   * soffice (на проде установлен) и кэшируем по sha1(путь + mtime + size):
   * файл на диске мог измениться, кэш по одному пути отдавал бы старое.
   * Конкурентность 2 — soffice прожорлив, 16 ГБ RAM не резиновые.
   */
  const PDF_CACHE = path.resolve(process.env.SHARED_DRIVE_CACHE || '/var/cache/asgard-drive');
  const OFFICE_EXT = new Set(['.doc', '.docx', '.rtf', '.odt', '.xls', '.xlsx', '.xlsm', '.ods', '.csv', '.ppt', '.pptx', '.odp']);
  const SHEET_EXT = new Set(['.xls', '.xlsx', '.xlsm', '.ods', '.csv']);
  const TEXT_EXT = new Set(['.doc', '.docx', '.rtf', '.odt']);
  const RENDER_CACHE_VER = 'v2';
  const convertQueue = [];
  let convertRunning = 0;
  /** Параллельные запросы на один ключ ждут один job — иначе tmp-<key> дерётся. */
  const inFlight = new Map();

  /** D-578: явный EACCES → понятная ошибка, без сырого mkdir stack в LogMonitor. */
  async function ensureCacheDir(dir) {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (e) {
      if (e && (e.code === 'EACCES' || e.code === 'EPERM')) {
        const err = new Error(`Нет прав на кэш PDF (${dir}): ${e.message}`);
        err.code = 'CACHE_EACCES';
        throw err;
      }
      throw e;
    }
  }

  function renderCacheKey(absPath, st) {
    const crypto = require('crypto');
    return crypto.createHash('sha1')
      .update(RENDER_CACHE_VER)
      .update('|')
      .update(absPath)
      .update('|')
      .update(path.basename(absPath))
      .update('|')
      .update(String(st.size))
      .update('|')
      .update(String(st.mtimeMs))
      .digest('hex');
  }

  async function findCachedPdf(key) {
    const outPdf = path.join(PDF_CACHE, `${key}.pdf`);
    try {
      const cached = await fs.stat(outPdf);
      if (cached.size > 0) return outPdf;
    } catch (_) { /* нет в кэше */ }
    return null;
  }

  /**
   * Конвертация Office → PDF.
   * 18.12.2026: кириллица/`№` в имени ломали soffice (КТТ.xls); raw execFile
   * оставлял сирот. Теперь: ASCII-имя in.<ext>, единый libreoffice.runSoffice,
   * явные фильтры Calc/Writer, сериализация по key, фолбэк SheetJS→PDF.
   */
  async function convertToPdf(absPath, st, relPath) {
    const key = renderCacheKey(absPath, st);
    const cached = await findCachedPdf(key);
    if (cached) return cached;

    if (inFlight.has(key)) return inFlight.get(key);

    const promise = new Promise((resolve, reject) => {
      convertQueue.push({
        job: () => runConvertJob(absPath, st, relPath, key),
        resolve,
        reject,
      });
      pumpQueue();
    });
    inFlight.set(key, promise);
    promise.finally(() => { inFlight.delete(key); });
    return promise;
  }

  async function copyLocalSource(absPath, relPath, localIn) {
    const relIn = (relPath || path.relative(ROOT, absPath).split(path.sep).join('/'));
    const { createWriteStream } = require('fs');
    let copied = false;
    try {
      const smbStream = smbBridge.stream(relIn, 0, 0);
      await pipeline(smbStream, createWriteStream(localIn));
      copied = true;
    } catch (_) { copied = false; }
    if (!copied || !fsSync.existsSync(localIn) || fsSync.statSync(localIn).size === 0) {
      await fs.copyFile(absPath, localIn);
    }
  }

  async function sofficeToPdf(localIn, outDir, profile, work, ext) {
    const lo = require('../services/libreoffice');
    const bin = lo.findBinarySync();
    if (!bin) throw new Error('soffice: LibreOffice не установлен');

    const isSheet = SHEET_EXT.has(ext);
    const isText = TEXT_EXT.has(ext);
    const convertTarget = isSheet
      ? 'pdf:calc_pdf_Export'
      : (isText ? 'pdf:writer_pdf_Export' : 'pdf');

    const env = { ...process.env, HOME: work, TMPDIR: work };
    const attempts = [];
    if (isSheet) {
      attempts.push([
        ...lo.baseArgs(profile),
        '--invisible', '--nodefault',
        '--infilter=MS Excel 97',
        '--convert-to', convertTarget,
        '--outdir', outDir,
        localIn,
      ]);
    }
    attempts.push([
      ...lo.baseArgs(profile),
      '--invisible', '--nodefault',
      '--convert-to', convertTarget,
      '--outdir', outDir,
      localIn,
    ]);
    if (convertTarget !== 'pdf') {
      attempts.push([
        ...lo.baseArgs(profile),
        '--invisible', '--nodefault',
        '--convert-to', 'pdf',
        '--outdir', outDir,
        localIn,
      ]);
    }

    let lastErr = '';
    for (const args of attempts) {
      const r = await lo.runSoffice(bin, args, {
        timeoutMs: 180000,
        env,
        sweepMarker: profile,
      });
      const produced = path.join(outDir, 'in.pdf');
      const made = await fs.stat(produced).catch(() => null);
      if (made && made.size > 0) return produced;
      // soffice иногда пишет PDF с исходным basename — ищем любой .pdf
      try {
        const files = await fs.readdir(outDir);
        const pdfName = files.find((f) => f.toLowerCase().endsWith('.pdf'));
        if (pdfName) {
          const p = path.join(outDir, pdfName);
          const st2 = await fs.stat(p).catch(() => null);
          if (st2 && st2.size > 0) return p;
        }
      } catch (_) { /* пусто */ }
      lastErr = String(r.stderr || r.stdout || '').slice(0, 300)
        || (r.timedOut ? 'timeout' : (`exit=${r.status}`));
    }
    throw new Error(`soffice: PDF не создан (${lastErr || 'unknown'})`);
  }

  async function spreadsheetFallbackPdf(localIn, outPdf, title) {
    const office = require('../services/office-build');
    const buf = await office.renderSpreadsheetPdf(localIn, { title });
    await fs.writeFile(outPdf, buf);
    return outPdf;
  }

  async function runConvertJob(absPath, st, relPath, key) {
    const outPdf = path.join(PDF_CACHE, `${key}.pdf`);
    const hit = await findCachedPdf(key);
    if (hit) return hit;

    await ensureCacheDir(PDF_CACHE);
    const work = path.join(PDF_CACHE, `tmp-${key}`);
    const outDir = path.join(work, 'out');
    const profile = path.join(work, 'profile');
    await ensureCacheDir(outDir);
    await ensureCacheDir(profile);

    const ext = extOf(absPath) || '.bin';
    // ASCII-имя: кириллица и «№» в basename ломали soffice (КТТ.xls).
    const localIn = path.join(work, `in${ext}`);
    const title = path.basename(absPath);

    try {
      await copyLocalSource(absPath, relPath, localIn);

      try {
        const produced = await sofficeToPdf(localIn, outDir, profile, work, ext);
        await fs.rename(produced, outPdf);
        return outPdf;
      } catch (sofficeErr) {
        if (SHEET_EXT.has(ext)) {
          log.warn(
            { err: String(sofficeErr && sofficeErr.message).slice(0, 300), path: relPath || absPath },
            '[shared-drive/render] soffice fail → SheetJS PDF fallback'
          );
          return await spreadsheetFallbackPdf(localIn, outPdf, title);
        }
        throw sofficeErr;
      }
    } finally {
      await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  function pumpQueue() {
    while (convertRunning < 2 && convertQueue.length) {
      const item = convertQueue.shift();
      convertRunning++;
      item.job()
        .then(item.resolve, item.reject)
        .finally(() => { convertRunning--; pumpQueue(); });
    }
  }

  fastify.get('/render', auth, async (request, reply) => {
    await assertMounted();
    const { abs, rel } = await driveFs.resolveSafe(request.query.path, { skipStat: true });
    let st = null;
    const smbSt = await smbBridge.stat(rel);
    if (smbSt && smbSt.exists) {
      if (smbSt.is_dir) return reply.code(400).send({ error: 'Это папка' });
      st = { size: smbSt.size, mtimeMs: smbSt.mtime ? Date.parse(smbSt.mtime) : 0 };
    } else if (smbSt && !smbSt.exists) {
      return reply.code(404).send({ error: 'Не найдено' });
    } else {
      try {
        st = await fs.stat(abs);
      } catch (e) {
        if (e.code === 'ENOENT') return reply.code(404).send({ error: 'Не найдено' });
        throw e;
      }
      if (st.isDirectory()) return reply.code(400).send({ error: 'Это папка' });
    }

    const ext = extOf(abs);
    if (!OFFICE_EXT.has(ext)) {
      return reply.code(400).send({ error: 'Этот тип в PDF не конвертируется — используйте /preview или /download' });
    }

    // HEAD: не гоняем soffice, если PDF ещё не в кэше — только проверка наличия.
    const isHead = String(request.method || '').toUpperCase() === 'HEAD';
    if (isHead) {
      const key = renderCacheKey(abs, st);
      const cached = await findCachedPdf(key);
      if (!cached) {
        return reply.code(404).send({ error: 'Превью ещё не готово — откройте файл (GET)' });
      }
      const pdfStat = await fs.stat(cached);
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Length', pdfStat.size)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=300')
        .code(200)
        .send();
    }

    let pdfPath;
    try {
      pdfPath = await convertToPdf(abs, st, rel);
    } catch (e) {
      const isPerm = e && (e.code === 'CACHE_EACCES' || e.code === 'EACCES' || e.code === 'EPERM');
      const line = isPerm
        ? `[shared-drive/render] нет прав на кэш: ${rel}`
        : `[shared-drive/render] FAIL ${rel}`;
      if (isPerm) log.warn({ err: e.message, path: rel }, line);
      else log.error({ err: e.message, path: rel, stack: e.stack && e.stack.split('\n').slice(0, 4) }, line);
      return reply.code(isPerm ? 503 : 500).send({
        error: isPerm
          ? 'Кэш просмотра документов недоступен (права на сервере)'
          : 'Не удалось подготовить просмотр документа',
        detail: String(e.message || e).slice(0, 500),
      });
    }

    const pdfStat = await fs.stat(pdfPath);
    audit(request, 'render', rel, { bytes: pdfStat.size });
    const name = path.basename(abs).replace(/\.[^.]+$/, '') + '.pdf';
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Length', pdfStat.size)
      .header('Content-Disposition', disposition('inline', name))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=300')
      .send(fsSync.createReadStream(pdfPath));
  });


  /* ── Загрузка ─────────────────────────────────────────────────────── */
  fastify.post('/upload', auth, async (request, reply) => {
    if (!canWrite(request)) {
      return reply.code(403).send({ error: 'Загружать файлы может рабочая роль CRM (вход выполнен)' });
    }
    await assertMounted();

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл не передан' });

    const { abs: dirAbs, rel: dirRel } = await driveFs.resolveSafe(request.query.path || '', { skipStat: true });
    const dirSmb = await smbBridge.stat(dirRel);
    if (dirSmb && dirSmb.exists && !dirSmb.is_dir) return reply.code(400).send({ error: 'Целевой путь — не папка' });
    if (dirSmb === null) {
      const stat = await fs.stat(dirAbs);
      if (!stat.isDirectory()) return reply.code(400).send({ error: 'Целевой путь — не папка' });
    }

    const originalName = path.basename(String(data.filename || 'file'));
    if (!originalName || originalName.includes('\0')) {
      return reply.code(400).send({ error: 'Некорректное имя файла' });
    }

    // Запись через SMB2 (FUSE-запись на проде зависала: dd 1 МиБ не
    // завершился за 180 с, 17.12.2026). Коллизию имён проверяем по SMB-листингу.
    const existing = await smbBridge.list(dirRel).catch(() => null);
    const existingNames = new Set((existing || []).map((i) => i.name));
    let targetName = originalName;
    if (existingNames.has(targetName)) {
      const ext = path.extname(originalName);
      const base = originalName.slice(0, originalName.length - ext.length);
      let n = 1;
      do {
        targetName = `${base} (${n})${ext}`;
        n++;
      } while (existingNames.has(targetName) && n < 1000);
    }
    const targetRel = dirRel ? `${dirRel}/${targetName}` : targetName;

    // Принимаем поток в /tmp: multer отдаёт multipart-поток, SMB-процесс
    // ждёт байты в stdin. Сначала локальная копия (быстро), затем SMB2.
    const tmpLocal = path.join(require('os').tmpdir(), `sd-upload-${process.pid}-${Date.now()}`);
    try {
      await pipeline(data.file, fsSync.createWriteStream(tmpLocal));
    } catch (e) {
      await fs.unlink(tmpLocal).catch(() => {});
      if (e.code === 'EACCES') return reply.code(403).send({ error: 'Нет прав на запись в эту папку' });
      throw e;
    }

    let writtenSize = 0;
    try {
      writtenSize = fsSync.statSync(tmpLocal).size;
    } catch (_) { writtenSize = 0; }

    if (data.file.truncated) {
      await fs.unlink(tmpLocal).catch(() => {});
      return reply.code(413).send({ error: 'Файл слишком большой' });
    }

    // Заливаем в шару: SMB2, при сбое — FUSE.
    let uploaded = false;
    try {
      await smbBridge.write(targetRel, fsSync.createReadStream(tmpLocal));
      uploaded = true;
    } catch (e) {
      log.warn({ err: e.message, path: targetRel }, '[shared-drive/upload] SMB-запись не удалась, пробую FUSE');
    }
    if (!uploaded) {
      const targetPath = path.join(dirAbs, targetName);
      const tmp = `${targetPath}.crm-part-${process.pid}-${Date.now()}`;
      try {
        await pipeline(fsSync.createReadStream(tmpLocal), fsSync.createWriteStream(tmp));
        await fs.rename(tmp, targetPath);
      } catch (e) {
        await fs.unlink(tmp).catch(() => {});
        await fs.unlink(tmpLocal).catch(() => {});
        if (e.code === 'EACCES') return reply.code(403).send({ error: 'Нет прав на запись в эту папку' });
        throw e;
      }
    }
    await fs.unlink(tmpLocal).catch(() => {});

    const written = { size: writtenSize };
    audit(request, 'upload', `${dirRel}/${targetName}`, { bytes: written.size });
    // Сброс кэша: иначе загруженный файл не появится до истечения TTL.
    invalidatePath(path.join(dirAbs, targetName));
    return { success: true, name: targetName, size: written.size, path: `${dirRel}/${targetName}`.replace(/^\//, '') };
  });

  /* ── Создание папки ───────────────────────────────────────────────── */
  fastify.post('/mkdir', auth, async (request, reply) => {
    if (!canWrite(request)) return reply.code(403).send({ error: 'Недостаточно прав' });
    await assertMounted();

    const parent = request.body && request.body.path;
    const name = String((request.body && request.body.name) || '').trim();
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') {
      return reply.code(400).send({ error: 'Некорректное имя папки' });
    }

    const { abs, rel } = await resolveSafe(parent || '');
    const target = path.join(abs, name);
    try {
      await fs.mkdir(target);
    } catch (e) {
      if (e.code === 'EEXIST') return reply.code(409).send({ error: 'Папка уже существует' });
      if (e.code === 'EACCES') return reply.code(403).send({ error: 'Нет прав на запись' });
      throw e;
    }
    audit(request, 'mkdir', `${rel}/${name}`);
    invalidatePath(target);
    return { success: true, path: `${rel}/${name}`.replace(/^\//, '') };
  });

  /* ── Переименование ───────────────────────────────────────────────── */
  fastify.post('/rename', auth, async (request, reply) => {
    if (!canWrite(request)) return reply.code(403).send({ error: 'Недостаточно прав' });
    await assertMounted();

    const body = request.body || {};
    const name = String(body.name || '').trim();
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') {
      return reply.code(400).send({ error: 'Некорректное новое имя' });
    }

    const { abs, rel } = await resolveSafe(body.path);
    const target = path.join(path.dirname(abs), name);
    if (fsSync.existsSync(target)) return reply.code(409).send({ error: 'Такое имя уже занято' });

    try {
      await fs.rename(abs, target);
    } catch (e) {
      if (e.code === 'EACCES') return reply.code(403).send({ error: 'Нет прав' });
      throw e;
    }
    const newRel = rel.split('/').slice(0, -1).concat(name).join('/');
    audit(request, 'rename', rel, { to: newRel });
    invalidatePath(abs);
    invalidatePath(target);
    return { success: true, path: newRel };
  });

  /* ── Удаление в корзину (не физическое) ───────────────────────────── */
  fastify.post('/trash', auth, async (request, reply) => {
    if (!canWrite(request)) return reply.code(403).send({ error: 'Недостаточно прав' });
    await assertMounted();

    const { abs, rel } = await resolveSafe(request.body && request.body.path);
    if (!rel) return reply.code(400).send({ error: 'Нельзя удалить корень' });

    const stamp = new Date().toISOString().slice(0, 10);
    const trashDir = path.join(ROOT, '_crm_trash', stamp);
    await fs.mkdir(trashDir, { recursive: true });

    let targetName = path.basename(abs);
    let target = path.join(trashDir, targetName);
    if (fsSync.existsSync(target)) {
      targetName = `${Date.now()}_${targetName}`;
      target = path.join(trashDir, targetName);
    }

    try {
      await fs.rename(abs, target);
    } catch (e) {
      if (e.code === 'EXDEV') return reply.code(500).send({ error: 'Не удалось переместить в корзину' });
      if (e.code === 'EACCES') return reply.code(403).send({ error: 'Нет прав' });
      throw e;
    }
    audit(request, 'trash', rel, { to: `_crm_trash/${stamp}/${targetName}` });
    invalidatePath(abs);
    invalidatePath(target);
    return { success: true, trashed: `_crm_trash/${stamp}/${targetName}` };
  });

  /* ── Поиск по всему диску ─────────────────────────────────────────────
   * Читает из shared_drive_index (миграция V569). Индекс строит воркер
   * src/services/shared-drive-indexer.js — рекурсивный обход «на лету»
   * занял бы 68 минут на 255 тыс. файлов.
   */
  const indexer = new (require('../services/shared-drive-indexer').SharedDriveIndexer)(fastify.db, log);

  fastify.get('/search', auth, async (request, reply) => {
    const q = String(request.query.q || '').trim();
    if (q.length < 2) {
      return reply.code(400).send({ error: 'Нужно минимум 2 символа для поиска' });
    }

    const limit = Math.min(parseInt(request.query.limit || '100', 10) || 100, 300);
    const ext = String(request.query.ext || '').trim().toLowerCase();
    const scope = String(request.query.scope || '').trim();

    // ── Многотокенный поиск (17.12.2026) ─────────────────────────────────
    // «паспорт АВД Преус» раньше искалось ОДНОЙ подстрокой в имени — 0
    // совпадений, потому что «Преус» в папке, а не в имени файла. Теперь
    // каждое слово запроса должно встретиться в пути ИЛИ имени (ILIKE);
    // ILIKE '%…%' + gin_trgm_ops работает по-прежнему.
    const terms = Array.from(new Set(
      q.replace(/[«»"]/g, ' ').split(/\s+/).filter((x) => x.length >= 2).map((x) => x.toLowerCase())
    )).slice(0, 8);
    if (!terms.length) terms.push(q.toLowerCase());

    const params = [];
    const where = [];
    for (const t of terms) {
      params.push(`%${t}%`);
      where.push(`(rel_path ILIKE $${params.length} OR name ILIKE $${params.length})`);
    }

    if (ext) {
      const list = ext.split(',').map((e) => (e.startsWith('.') ? e : '.' + e));
      params.push(list);
      where.push(`ext = ANY($${params.length})`);
    }
    if (scope) {
      params.push(scope.replace(/\/+$/, '') + '/%');
      where.push(`rel_path LIKE $${params.length}`);
    }

    params.push(limit);

    let rows;
    try {
      const r = await fastify.db.query(
        `SELECT rel_path, name, is_dir, size_bytes, mtime, ext
           FROM shared_drive_index
          WHERE ${where.join(' AND ')}
          ORDER BY
            -- сначала точное совпадение, потом начало имени, потом остальное
            CASE WHEN lower(name) = lower($${params.length + 1}) THEN 0
                 WHEN lower(name) LIKE lower($${params.length + 1}) || '%' THEN 1
                 ELSE 2 END,
            similarity(name, $${params.length + 1}) DESC,
            mtime DESC NULLS LAST
          LIMIT $${params.length}`,
        [...params, q]
      );
      rows = r.rows;
    } catch (e) {
      // таблицы ещё нет — миграция не применена
      if (/shared_drive_index/.test(e.message)) {
        return reply.code(503).send({ error: 'Поиск ещё не готов: индекс не создан', detail: 'Примените миграцию V569' });
      }
      throw e;
    }

    const st = await indexer.state().catch(() => null);
    audit(request, 'search', scope || null, { q, found: rows.length });

    return {
      query: q,
      found: rows.length,
      items: rows.map((r) => ({
        name: r.name,
        path: r.rel_path,
        dir: r.rel_path.includes('/') ? r.rel_path.slice(0, r.rel_path.lastIndexOf('/')) : '',
        is_dir: r.is_dir,
        size: r.size_bytes,
        mtime: r.mtime,
        ext: r.ext,
      })),
      index: st ? {
        total: null,
        running: st.running,
        scanned: Number(st.scanned || 0),
        finished_at: st.finished_at,
        last_error: st.last_error,
      } : null,
    };
  });

  /* ── Управление индексом ──────────────────────────────────────────── */
  fastify.get('/index/state', auth, async (request, reply) => {
    const st = await indexer.state().catch(() => null);
    if (!st) return reply.code(503).send({ error: 'Индекс не создан — примените миграцию V569' });
    const total = await indexer.count().catch(() => 0);
    return {
      running: st.running,
      indexed: total,
      scanned: Number(st.scanned || 0),
      started_at: st.started_at,
      finished_at: st.finished_at,
      last_error: st.last_error,
    };
  });

  fastify.post('/index/rebuild', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Переиндексацию может запускать ADMIN или офис-менеджер' });
    if (indexer.running) return reply.code(409).send({ error: 'Индексация уже идёт' });

    // Не держим запрос: обход 255 тыс. файлов идёт минутами
    indexer.run().catch((e) => log.error({ err: e.message }, '[shared-drive-index] фон упал'));
    return { started: true, message: 'Индексация запущена в фоне' };
  });

  fastify.post('/index/stop', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Остановить индексацию может ADMIN или офис-менеджер' });
    indexer.stop();
    return { stopped: true };
  });

  /* ── OCR-контур сканов (V570) ──────────────────────────────────────
   * Воркер: scan-ocr-worker.js — читает scan и ObshayaAsgard/СКАНЫ,
   * tesseract → ИИ → переименование «СОГЛ - Доп. соглашение…».
   * Днём (8-20) один поток и пауза 15 с; ночью — быстрее. */
  const scanOcr = new (require('../services/scan-ocr-worker').ScanOcrWorker)(fastify.db, log);

  fastify.get('/ocr/state', auth, async (request, reply) => {
    try {
      const st = await scanOcr.stats();
      const settings = await scanOcr._getSettings();
      return { ...st, settings };
    } catch (e) {
      if (/shared_drive_ocr/.test(e.message)) {
        return reply.code(503).send({ error: 'OCR-таблицы не созданы', detail: 'Примените миграцию V570' });
      }
      throw e;
    }
  });

  fastify.post('/ocr/settings', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Настройки OCR — ADMIN или офис-менеджер' });
    try {
      const s = await scanOcr.setSettings(request.body || {});
      return { ok: true, settings: s };
    } catch (e) {
      return reply.code(500).send({ error: 'Не удалось сохранить настройки', detail: e.message });
    }
  });

  fastify.post('/ocr/start', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Запуск OCR — ADMIN или офис-менеджер' });
    try {
      await scanOcr.setSettings({ enabled: '1' });
      await scanOcr.start();
      return { ok: true, message: 'OCR-контур включён' };
    } catch (e) {
      return reply.code(500).send({ error: 'Не удалось запустить OCR', detail: e.message });
    }
  });

  fastify.post('/ocr/stop', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Остановка OCR — ADMIN или офис-менеджер' });
    try {
      await scanOcr.setSettings({ enabled: '0' });
      scanOcr.stop();
      return { ok: true, message: 'OCR-контур выключен' };
    } catch (e) {
      return reply.code(500).send({ error: 'Не удалось остановить OCR', detail: e.message });
    }
  });

  /* ── Состояние диска ──────────────────────────────────────────────── */
  fastify.get('/status', auth, async (request, reply) => {
    try {
      await assertMounted();
      const st = await fs.stat(ROOT);
      return {
        mounted: true,
        root: ROOT,
        office: isOfficeClient(request),
        can_write: canWrite(request),
        mtime: st.mtime.toISOString(),
      };
    } catch (e) {
      return reply.code(503).send({ mounted: false, root: ROOT, error: e.message });
    }
  });

  /* ── Распределение сканов по связанным папкам (V573) ──────────────────
   * Требование заказчика (18.12.2026): скан лежит в СКАНЫ 72 часа, потом
   * его перемещают в подходящую папку. Папку выбирает Мимир по СОДЕРЖИМОМУ
   * (OCR скана + файлы/тексты в папке-кандидате), а не только по названию.
   *
   * /distribute/state   — статус очереди и настройки.
   * /distribute/settings — настроить порог уверенности/задержку/включить.
   * /distribute/plan     — dry-run: спросить Мимира про 1..N файлов, НЕ двигая.
   * /distribute/apply    — переместить по решению Мимира (уверенность >= порога).
   * /distribute/run      — запустить тик воркера прямо сейчас.
   */
  const distributor = () => fastify.scanDistributor || null;

  fastify.get('/distribute/state', auth, async () => {
    const d = distributor();
    if (!d) return { ok: false, error: 'контур распределения не запущен' };
    try {
      const state = await d.state();
      return { ok: true, ...state };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 300) };
    }
  });

  fastify.post('/distribute/settings', auth, async (request, reply) => {
    if (!canManageIndex(request)) return reply.code(403).send({ error: 'Недостаточно прав' });
    const body = request.body || {};
    const allowed = ['enabled', 'hold_hours', 'min_confidence', 'batch_size', 'interval_ms'];
    const updates = [];
    for (const k of allowed) {
      if (body[k] === undefined) continue;
      updates.push(k);
      await fastify.db.query(
        `INSERT INTO shared_drive_distribution_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, String(body[k])]
      );
    }
    return { ok: true, updated: updates };
  });

  /**
   * Dry-run: спросить Мимира про один или несколько сканов из СКАНЫ.
   * Тело: { paths?: string[], limit?: number }.
   * Возвращает решение по каждому (папка/уверенность/почему) БЕЗ переноса —
   * это безопасный способ проверить работу «на 10 тестовых файлах».
   */
  fastify.post('/distribute/plan', auth, async (request, reply) => {
    const d = distributor();
    if (!d) return reply.code(503).send({ error: 'контур распределения не запущен' });
    const body = request.body || {};
    let paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
    if (!paths.length) {
      const limit = Math.max(1, Math.min(50, Number(body.limit) || 10));
      const r = await fastify.db.query(
        `SELECT rel_path FROM shared_drive_ocr
          WHERE rel_path LIKE 'ObshayaAsgard/СКАНЫ/%' AND status='done'
            AND new_name IS NOT NULL AND new_name <> ''
            AND coalesce(ocr_quality, 0) >= 50
          ORDER BY processed_at DESC NULLS LAST, id DESC
          LIMIT $1`, [limit]
      );
      paths = r.rows.map((x) => x.rel_path);
    }
    if (!paths.length) return { ok: true, items: [], note: 'нет сканов для проверки' };
    const out = [];
    for (const p of paths) {
      try {
        const res = await d.planOne({ rel_path: p }, { apply: false });
        out.push(res);
      } catch (e) {
        out.push({ ok: false, rel_path: p, error: String(e.message || e).slice(0, 300) });
      }
    }
    return { ok: true, count: out.length, items: out };
  });

  /**
   * Применить решение Мимира. По умолчанию переносит только при уверенности
   * >= порога (70). Тело: { paths?: string[], limit?: number, minConfidence?: number }.
   * Возвращает фактически перемещённые пути и отказы.
   */
  fastify.post('/distribute/apply', auth, async (request, reply) => {
    if (!canWrite(request)) return reply.code(403).send({ error: 'Недостаточно прав' });
    const d = distributor();
    if (!d) return reply.code(503).send({ error: 'контур распределения не запущен' });
    const body = request.body || {};
    const minConfidence = Number(body.minConfidence || 70);
    let paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
    if (!paths.length) {
      const limit = Math.max(1, Math.min(50, Number(body.limit) || 10));
      const r = await fastify.db.query(
        `SELECT rel_path FROM shared_drive_ocr
          WHERE rel_path LIKE 'ObshayaAsgard/СКАНЫ/%' AND status='done'
            AND new_name IS NOT NULL AND new_name <> ''
            AND coalesce(ocr_quality, 0) >= 50
          ORDER BY processed_at DESC NULLS LAST, id DESC
          LIMIT $1`, [limit]
      );
      paths = r.rows.map((x) => x.rel_path);
    }
    const out = [];
    for (const p of paths) {
      try {
        const res = await d.planOne({ rel_path: p }, { apply: true, minConfidence });
        out.push(res);
      } catch (e) {
        out.push({ ok: false, rel_path: p, error: String(e.message || e).slice(0, 300) });
      }
    }
    return { ok: true, count: out.length, items: out };
  });
}

module.exports = routes;
module.exports.ROOT = ROOT;
