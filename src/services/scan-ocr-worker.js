'use strict';

/**
 * ASGARD CRM — OCR-контур сканов общей папки офиса (V570).
 *
 * Что делает:
 *   1. берёт файлы из папок scan и ObshayaAsgard/СКАНЫ (только pdf/jpg),
 *      свежие первыми (новый скан принтера обрабатывается в первую очередь);
 *   2. распознаёт текст: tesseract rus+eng (для PDF — pdftoppm → PNG → tesseract);
 *   3. классифицирует через ИИ: тип (аббревиатура 3-4 буквы) + название до 5 слов;
 *   4. переименовывает файл: «СОГЛ - Доп. соглашение к договору 2026023333.pdf»;
 *   5. пишет результат в shared_drive_ocr и обновляет shared_drive_index.
 *
 * Ночью (20:00–08:00) — быстрее: пауза 5 с, до 2 потоков; днём — 1 поток,
 * пауза 15 с, nice 10 — чтобы не грузить прод.
 *
 * Управление: /api/shared-drive/ocr/* (settings, start, stop, state).
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const crypto = require('crypto');

const smbBridge = require('./smb-bridge');
const aiProvider = require('./ai-provider');

const ROOT = path.resolve(process.env.SHARED_DRIVE_ROOT || '/mnt/asgard-fuse/192.168.22.10/WorkFolder');
const SCAN_DIRS = ['scan', 'ObshayaAsgard/СКАНЫ'];
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png']);
const TESSERACT = process.env.TESSERACT_BIN || '/usr/bin/tesseract';
const PDFTOPPM = process.env.PDFTOPPM_BIN || '/usr/bin/pdftoppm';
const MAX_TEXT_CHARS = 20000;

/** Аббревиатуры типов документов (согласовано с заказчиком 17.12.2026).
 *  Правила: читаемые (не «ПИСЬ»/«ДРУГ»), 2–5 букв, без выдуманных ИИ кодов. */
const DOC_TYPES = {
  'ДОГ': 'Договор',
  'СОГЛ': 'Доп. соглашение',
  'СЧЕТ': 'Счёт',
  'КП': 'Коммерческое предложение',
  'ЗАЯВ': 'Заявка',
  'АКТ': 'Акт',
  'ПИСЬМО': 'Письмо',
  'НАКЛАД': 'Накладная',
  'ПРОТ': 'Протокол',
  'СПРАВКА': 'Справка',
  'ПРИЛ': 'Приложение к договору',
  'ДОВЕР': 'Доверенность',
  'УДОСТ': 'Удостоверение',
  'ПАСПОРТ': 'Паспорт',
  'ТЗ': 'Техническое задание',
  'СМЕТА': 'Смета',
  'ПЛАТЕЖ': 'Платёжное поручение',
  'БИЛЕТ': 'Билет',
  'СЕРТИФ': 'Сертификат',
  'ПРОЧЕЕ': 'Прочее',
};

const TYPE_CODES = Object.keys(DOC_TYPES);

/** Код «прочее» — когда классификация не дала уверенного типа. */
const FALLBACK_TYPE = 'ПРОЧЕЕ';

function extOf(name) {
  const m = /(\.[^.\\/]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function isJunk(name) {
  return !name || /^(~\$|\.smbdelete|\._)/.test(name)
    || ['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(name);
}

/** Календарь МСК: день = 08:00–20:00, ночь = остальное. */
function isDayNow() {
  const now = new Date();
  const msk = new Date(now.getTime() + (now.getTimezoneOffset() + 180) * 60000);
  const h = msk.getHours();
  return h >= 8 && h < 20;
}

class ScanOcrWorker {
  constructor(db, log) {
    this.db = db;
    this.log = log;
    this._timer = null;
    this._running = false;
    this._stopped = false;
    this._state = {
      processed: 0, skipped: 0, failed: 0,
      startedAt: null,
    };
    this._cache = new Map(); // rel_path -> mtime
  }

  /* ── Settings ─────────────────────────────────────────────────── */
  async _getSettings() {
    const defaults = {
      enabled: '0',
      day_class: 'slow',
      day_interval_ms: '15000',
      night_interval_ms: '5000',
      batch_size: '3',
      max_pages: '5',
    };
    try {
      const r = await this.db.query('SELECT key, value FROM shared_drive_ocr_settings');
      const out = { ...defaults };
      for (const row of r.rows) out[row.key] = row.value;
      return out;
    } catch (_) {
      return defaults;
    }
  }

  async setSettings(obj) {
    const allowed = ['enabled', 'day_class', 'day_interval_ms', 'night_interval_ms', 'batch_size', 'max_pages'];
    for (const [k, v] of Object.entries(obj || {})) {
      if (!allowed.includes(k)) continue;
      await this.db.query(
        `INSERT INTO shared_drive_ocr_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, String(v)]
      );
    }
    return this._getSettings();
  }

  /* ── Старт/стоп ────────────────────────────────────────────────── */
  async start() {
    if (this._timer) return { ok: true, already: true };
    this._stopped = false;
    this._loop().catch((e) => this.log?.error?.({ err: e.message }, '[ScanOCR] loop crashed'));
    return { ok: true };
  }

  stop() {
    this._stopped = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    return { ok: true };
  }

  /* ── Основной цикл ─────────────────────────────────────────────── */
  async _loop() {
    if (this._stopped) return;
    try {
      // При старте подбираем файлы, застрявшие в running после рестарта/остановки
      // (attempts < 3 — иначе считаем битыми).
      await this.db.query(
        `UPDATE shared_drive_ocr SET status = 'pending', updated_at = NOW()
          WHERE status = 'running' AND attempts < 3`
      ).catch(() => {});
      const s = await this._getSettings();
      if (s.enabled !== '1') {
        this._schedule(15000);
        return;
      }

      // 1. Синхронизируем список файлов из SMB-моста — НЕ на каждом тике.
      // SMB-мост один процесс: пока он отдаёт 5000 записей (scan + СКАНЫ),
      // листинги пользователя ждут в очереди (дефект 17.12.2026: папки
      // открывались 10-60 с). Сканируем раз в 10 минут, а не каждые 15 с.
      const scanEvery = Number(s.scan_interval_sec || 600) * 1000;
      const lastScan = Number(s.last_scan_at || 0);
      if (!lastScan || Date.now() - lastScan >= scanEvery) {
        await this._refreshQueue();
        await this.db.query(
          `INSERT INTO shared_drive_ocr_settings (key, value) VALUES ('last_scan_at', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [String(Date.now())]
        );
      }

      // 2. Берём следующую пачку
      const batch = await this._nextBatch(Number(s.batch_size) || 3);
      if (!batch.length) {
        this._schedule(60000); // очередь пуста — ждём новую
        return;
      }

      const day = isDayNow();
      const intervalMs = Number(day ? s.day_interval_ms : s.night_interval_ms) || 15000;
      const dayClass = day ? String(s.day_class || 'slow') : 'fast';

      // 3. Обрабатываем пачку (пачки 2-5 шт.)
      const concurrency = dayClass === 'fast' ? 2 : 1;
      await this._processBatch(batch, { concurrency, maxPages: Number(s.max_pages) || 5 });

      // 4. Пауза между пачками
      this._schedule(intervalMs);
    } catch (e) {
      this.log?.warn?.({ err: e.message }, '[ScanOCR] tick failed');
      this._schedule(30000);
    }
  }

  _schedule(ms) {
    if (this._stopped) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._loop().catch(() => {});
    }, ms);
  }

  /* ── Обнаружение новых файлов ──────────────────────────────────── */
  async _refreshQueue() {
    // Сначала проверяем новые файлы в scan/СКАНЫ, которых ещё нет в БД
    for (const dir of SCAN_DIRS) {
      let items;
      try {
        items = await smbBridge.list(dir);
      } catch (e) {
        this.log?.warn?.({ dir, err: e.message }, '[ScanOCR] не прочитать каталог');
        continue;
      }

      const files = items.filter((i) => !i.is_dir && !isJunk(i.name)
        && (IMG_EXT.has(extOf(i.name)) || extOf(i.name) === '.pdf'));

      if (!files.length) continue;

      // проверяем, какие уже в очереди (сравниваем по пути; mtime в очереди нет)
      const rels = files.map((f) => `${dir}/${f.name}`);
      const existing = await this.db.query(
        'SELECT rel_path FROM shared_drive_ocr WHERE rel_path = ANY($1)',
        [rels]
      );
      const known = new Set(existing.rows.map((r) => r.rel_path));

      const fresh = files.filter((f) => !known.has(`${dir}/${f.name}`));

      for (const f of fresh) {
        const rel = `${dir}/${f.name}`;
        await this.db.query(
          `INSERT INTO shared_drive_ocr (rel_path, original_name, status)
           VALUES ($1, $2, 'pending')
           ON CONFLICT (rel_path) DO NOTHING`,
          [rel, f.name]
        );
      }
    }
  }

  async _nextBatch(limit) {
    // Порядок: СТАРЫЕ ПЕРВЫМИ (решение заказчика 17.12.2026).
    // mtime лежит в shared_drive_index — по нему и сортируем.
    const r = await this.db.query(
      `SELECT o.id, o.rel_path, o.original_name
         FROM shared_drive_ocr o
         LEFT JOIN shared_drive_index i ON i.rel_path = o.rel_path
        WHERE o.status = 'pending'
        ORDER BY i.mtime ASC NULLS LAST, o.id ASC
        LIMIT $1`,
      [limit]
    );
    return r.rows;
  }

  /* ── Обработка пачки ───────────────────────────────────────────── */
  async _processBatch(batch, opts = {}) {
    const { concurrency = 1, maxPages = 5 } = opts;
    const workers = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(this._worker(batch, i, concurrency, maxPages));
    }
    await Promise.all(workers);
  }

  async _worker(batch, offset, step, maxPages) {
    for (let i = offset; i < batch.length; i += step) {
      if (this._stopped) break;
      await this._processOne(batch[i], maxPages);
      // пауза между файлами внутри пачки
      await new Promise((r) => setTimeout(r, isDayNow() ? 3000 : 1500));
    }
  }

  async _processOne(row, maxPages) {
    const relPath = row.rel_path;
    const abs = path.join(ROOT, relPath);

    await this.db.query(
      `UPDATE shared_drive_ocr SET status = 'running', attempts = attempts + 1, updated_at = NOW() WHERE id = $1`,
      [row.id]
    );

    try {
      // Существование проверяем по SMB2 (~200 мс), не по FUSE (3–7 с): из-за
      // медленного FUSE-стата файлы ложно помечались «файл не найден»
      // (18.12.2026: 11 ошибок). Файлы, которые скан-сервер успел убрать
      // или переименовать, снимаем с очереди как skipped, а не failed.
      const smbSt = await smbBridge.stat(relPath);
      if (smbSt && smbSt.exists === false) {
        await this.db.query(
          `UPDATE shared_drive_ocr SET status = 'skipped', last_error = 'файла нет на диске', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
          [row.id]
        );
        this._state.skipped++;
        return;
      }
      if (!smbSt) {
        const st = await fsp.stat(abs).catch(() => null);
        if (!st) {
          await this.db.query(
            `UPDATE shared_drive_ocr SET status = 'skipped', last_error = 'файла нет на диске', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
            [row.id]
          );
          this._state.skipped++;
          return;
        }
      }
      // Пустые файлы (0 байт): сканер оставил битый скан. Раньше pdftoppm
      // падал с «Document stream is empty» и файл навсегда оставался failed.
      const fsize = smbSt && smbSt.exists ? Number(smbSt.size || 0) : 0;
      if (smbSt && smbSt.exists && fsize === 0) {
        await this.db.query(
          `UPDATE shared_drive_ocr SET status = 'skipped', last_error = 'пустой файл (0 байт)', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
          [row.id]
        );
        this._state.skipped++;
        return;
      }

      const ext = extOf(relPath);
      const tmpDir = path.join('/tmp', 'scan-ocr-' + row.id + '-' + crypto.randomBytes(4).toString('hex'));
      await fsp.mkdir(tmpDir, { recursive: true });

      // Читаем файл через SMB2-поток в локальный /tmp: FUSE smbnetfs на проде
      // отдаёт ~9 КБ/с (17.12.2026), tesseract с FUSE-пути читал бы скан
      // десятки секунд и грузил канал. SMB2 — ~400 КБ/с. При сбое — FUSE.
      const localIn = path.join(tmpDir, 'input' + ext);
      let gotLocal = false;
      try {
        const { createWriteStream } = require('fs');
        const { pipeline } = require('stream/promises');
        await pipeline(smbBridge.stream(relPath, 0, 0), createWriteStream(localIn));
        gotLocal = fs.statSync(localIn).size > 0;
      } catch (_) { gotLocal = false; }
      if (!gotLocal) {
        try { await fsp.copyFile(abs, localIn); gotLocal = true; } catch (_) { gotLocal = false; }
      }
      const readPath = gotLocal ? localIn : abs;

      let text = '';
      try {
        if (ext === '.pdf') {
          text = await this._ocrPdf(readPath, tmpDir, maxPages);
        } else {
          text = await this._ocrImage(readPath);
        }
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      text = String(text || '').replace(/\x00/g, '').trim();
      const chars = text.length;

      // Если текста нет — это не документ (или пустой скан)
      if (chars < 10) {
        await this.db.query(
          `UPDATE shared_drive_ocr SET status = 'skipped', ocr_chars = $2, ocr_text = $3, last_error = 'нет текста', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
          [row.id, chars, text.slice(0, MAX_TEXT_CHARS)]
        );
        this._state.skipped++;
        return;
      }

      // Классификация через ИИ
      const cls = await this._classify(text);

      // Качество OCR: доля русских букв в тексте. Ниже 35% — мусор
      // (tesseract не смог прочитать скан): такой файл НЕ переименовываем,
      // оставляем исходное имя (БЖ.pdf, Паспорт на баллон.pdf…). Иначе
      // десятки разных документов получают одно имя «Нечитаемый скан».
      const ruLetters = (text.match(/[А-Яа-яЁё]/g) || []).length;
      const quality = chars > 0 ? Math.round((100 * ruLetters) / chars) : 0;

      // Дубли: sha256 содержимого файла. Одинаковый хеш = один и тот же
      // документ отсканирован дважды → настоящий дубль.
      let fileHash = null;
      try {
        const buf = await fsp.readFile(abs);
        fileHash = crypto.createHash('sha256').update(buf).digest('hex');
      } catch (_) { /* не смогли прочитать — не критично */ }

      let isDup = false;
      let dupOf = null;
      if (fileHash) {
        const dup = await this.db.query(
          `SELECT id FROM shared_drive_ocr
            WHERE file_hash = $1 AND id <> $2 AND status = 'done' AND is_duplicate = false
            ORDER BY id LIMIT 1`,
          [fileHash, row.id]
        );
        if (dup.rows.length) { isDup = true; dupOf = dup.rows[0].id; }
      }

      // Мусорный OCR или дубль: не переименовываем
      if (quality < 35 || isDup) {
        await this.db.query(
          `UPDATE shared_drive_ocr
              SET status = 'done', ocr_chars = $2, ocr_text = $3, doc_type = $4,
                  ocr_quality = $5, file_hash = $6, is_duplicate = $7, duplicate_of = $8,
                  new_name = NULL, doc_title = NULL, updated_at = NOW(), processed_at = NOW()
            WHERE id = $1`,
          [row.id, chars, text.slice(0, MAX_TEXT_CHARS), FALLBACK_TYPE, quality, fileHash, isDup, dupOf]
        );
        this._state.processed++;
        this.log?.info?.({ file: row.original_name, quality, isDup }, '[ScanOCR] без переименования');
        return;
      }

      // Код — ТОЛЬКО из списка DOC_TYPES (ИИ иногда выдумывает «ЛИСТ», «ПРИК»).
      // Без обрезания до 4 букв: «ПИСЬМО» остаётся «ПИСЬМО», а не «ПИСЬ».
      const rawCode = String((cls && cls.type) || '').toUpperCase().replace(/[^А-ЯЁA-Z0-9]/g, '');
      const code = DOC_TYPES[rawCode] ? rawCode : FALLBACK_TYPE;
      const title = String((cls && cls.title) || '').trim().slice(0, 120);
      const safeTitle = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();

      // Новое имя: «СОГЛ - Доп. соглашение…» + расширение
      const baseName = (safeTitle ? `${code} - ${safeTitle}` : `${code} - скан`).slice(0, 120).trim();
      const newName = `${baseName}${ext}`;
      const dir = path.dirname(relPath);
      const newRel = `${dir}/${newName}`;

      // Переименовываем (если имя не совпало)
      if (newRel !== relPath) {
        // Коллизию проверяем сразу в двух местах: на диске (SMB2-стат, ~200 мс,
        // не FUSE) и в shared_drive_ocr — иначе UPDATE rel_path падал с
        // duplicate key (18.12.2026: 14 ошибок).
        let target = newRel;
        let n = 1;
        for (;;) {
          const disk = await smbBridge.stat(target);
          const dbDup = await this.db.query(
            'SELECT 1 FROM shared_drive_ocr WHERE rel_path = $1 AND id <> $2 LIMIT 1',
            [target, row.id]
          );
          if (!(disk && disk.exists) && !dbDup.rows.length) break;
          target = `${dir}/${baseName} (${n})${ext}`;
          n++;
        }
        // Переименовываем через SMB2 (FUSE-rename на проде падал с EIO),
        // при сбое — через FUSE.
        const hadSrc = await fsp.stat(abs).catch(() => null);
        if (!hadSrc) {
          await this.db.query(
            `UPDATE shared_drive_ocr SET status = 'skipped', last_error = 'файла нет на диске', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
            [row.id]
          );
          this._state.skipped++;
          return;
        }
        let renamed = false;
        try {
          await smbBridge.rename(relPath, target);
          renamed = true;
        } catch (e) {
          this.log?.warn?.({ path: relPath, err: e.message }, '[ScanOCR] SMB-rename не удался, пробую FUSE');
        }
        if (!renamed) {
          try {
            await fsp.rename(abs, path.join(ROOT, target));
          } catch (e) {
            // Файл уже переименован кем-то (сканер/сотрудник) — не ошибка.
            if (e.code === 'ENOENT' || e.code === 'EIO') {
              await this.db.query(
                `UPDATE shared_drive_ocr SET status = 'skipped', last_error = 'файла нет на диске', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
                [row.id]
              );
              this._state.skipped++;
              return;
            }
            throw e;
          }
        }
        await this.db.query(
          `UPDATE shared_drive_ocr SET rel_path = $2, new_name = $3, doc_type = $4, doc_title = $5, ocr_chars = $6, ocr_text = $7, ocr_quality = $8, file_hash = $9, status = 'done', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
          [row.id, target, newName, code, title, chars, text.slice(0, MAX_TEXT_CHARS), quality, fileHash]
        );
        // обновляем индекс поиска
        await this.db.query(
          `UPDATE shared_drive_index SET rel_path = $2, name = $3 WHERE rel_path = $1`,
          [row.rel_path, target, newName]
        ).catch(() => {});
      } else {
        await this.db.query(
          `UPDATE shared_drive_ocr SET new_name = $2, doc_type = $3, doc_title = $4, ocr_chars = $5, ocr_text = $6, ocr_quality = $7, file_hash = $8, status = 'done', updated_at = NOW(), processed_at = NOW() WHERE id = $1`,
          [row.id, newName, code, title, chars, text.slice(0, MAX_TEXT_CHARS), quality, fileHash]
        );
      }

      this._state.processed++;
      this.log?.info?.({ file: newName, type: code, chars, quality }, '[ScanOCR] обработан');
    } catch (e) {
      await this.db.query(
        `UPDATE shared_drive_ocr SET status = 'failed', last_error = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, String(e.message || e).slice(0, 500)]
      );
      this._state.failed++;
      this.log?.warn?.({ path: relPath, err: e.message }, '[ScanOCR] ошибка файла');
    }
  }

  /* ── OCR ────────────────────────────────────────────────────────── */
  /**
   * Определить угол поворота скана через Tesseract OSD.
   * Возвращает 0/90/180/270 — на сколько градусов ПО ЧАСОВОЙ стрелке
   * повернуть картинку, чтобы текст стал горизонтальным. 0 при неудаче.
   *
   * Зачем (18.12.2026): половина сканов принтера лежит боком (Orientation 270).
   * Без автоповорота tesseract читал мусор, quality < 35% — и файл не
   * переименовывался, хотя документ читаемый. Нашёл: 568 таких файлов в scan.
   */
  async _detectRotate(absPath) {
    return new Promise((resolve) => {
      execFile(TESSERACT, [absPath, 'stdout', '--psm', '0', '-l', 'osd'], {
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024,
      }, (err, stdout) => {
        const out = String(stdout || '') + (err ? String(err.message || '') : '');
        const m = /Rotate:\s*(\d+)/.exec(out);
        const deg = m ? (Number(m[1]) % 360) : 0;
        resolve([0, 90, 180, 270].includes(deg) ? deg : 0);
      });
    });
  }

  /** Повернуть картинку через ImageMagick (есть на проде) в новый файл. */
  async _rotateImage(src, deg, outPath) {
    const arg = String(deg);
    await new Promise((resolve, reject) => {
      execFile('/usr/bin/convert', [src, '-rotate', arg, outPath], {
        timeout: 60000,
        maxBuffer: 4 * 1024 * 1024,
      }, (err) => {
        if (err) return reject(new Error('convert rotate: ' + err.message));
        resolve();
      });
    });
    return outPath;
  }

  async _ocrImage(absPath) {
    // tesseract читает картинку напрямую; psm 6 — единый блок текста (сканы).
    // Сначала OSD-ориентация: повёрнутые сканы (90/180/270) читаются мусором
    // без автоповорота (18.12.2026).
    const runTess = (target) => new Promise((resolve, reject) => {
      execFile(TESSERACT, [target, 'stdout', '-l', 'rus+eng', '--psm', '6'], {
        timeout: 120000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, OMP_THREAD_LIMIT: isDayNow() ? '1' : '2' },
      }, (err, stdout) => {
        if (err) return reject(new Error('tesseract: ' + err.message));
        resolve(stdout || '');
      });
    });

    let pathForOcr = absPath;
    let tmpRotated = null;
    let tmpContrast = null;
    try {
      const deg = await this._detectRotate(absPath);
      if (deg) {
        tmpRotated = `${absPath}.rot${deg}.png`;
        await this._rotateImage(absPath, deg, tmpRotated);
        pathForOcr = tmpRotated;
      }
    } catch (_) { /* OSD/convert не сработали — читаем как есть */ }

    // Бледный скан (низкий контраст): tesseract по серому листу почти не видит
    // текст. Нормализуем контраст через ImageMagick (-normalize) и пробуем ещё
    // раз, если первый проход дал мало текста (18.12.2026).
    let text = '';
    try {
      text = await runTess(pathForOcr);
    } catch (e) {
      if (pathForOcr !== absPath) {
        try { text = await runTess(absPath); } catch (_) { /* отдадим исходную ошибку */ }
      } else {
        throw e;
      }
    }
    if (String(text).replace(/\s/g, '').length < 10) {
      try {
        tmpContrast = `${pathForOcr}.norm.png`;
        await new Promise((resolve, reject) => {
          execFile('/usr/bin/convert', [pathForOcr, '-normalize', '-contrast-stretch', '1%x1%', tmpContrast], {
            timeout: 60000,
            maxBuffer: 4 * 1024 * 1024,
          }, (err) => { if (err) reject(err); else resolve(); });
        });
        const t2 = await runTess(tmpContrast);
        if (t2.replace(/\s/g, '').length > String(text).replace(/\s/g, '').length) text = t2;
      } catch (_) { /* нормализация не помогла */ }
    }
    try {
      return text;
    } finally {
      if (tmpRotated) await fsp.unlink(tmpRotated).catch(() => {});
      if (tmpContrast) await fsp.unlink(tmpContrast).catch(() => {});
    }
  }

  async _ocrPdf(absPath, tmpDir, maxPages) {
    // pdftoppm: только первые maxPages страниц, 150 dpi — компромисс качество/скорость.
    // Если текста нет — пробуем 300 dpi: часть сканов при 150 dpi не читается
    // (тонкий шрифт / бледная печать), а при 300 dpi текст распознаётся
    // (18.12.2026: 9 skipped «нет текста» проверены — большинство пустые,
    // но 1-2 читаются при повышении dpi).
    const tryRender = async (dpi) => {
      const prefix = path.join(tmpDir, `page${dpi}`);
      await new Promise((resolve, reject) => {
        execFile(PDFTOPPM, ['-r', String(dpi), '-png', '-f', '1', '-l', String(maxPages), absPath, prefix], {
          timeout: 180000,
          maxBuffer: 16 * 1024 * 1024,
        }, (err) => {
          if (err) return reject(new Error('pdftoppm: ' + err.message));
          resolve();
        });
      });
      return (await fsp.readdir(tmpDir)).filter((f) => f.startsWith(`page${dpi}`) && f.endsWith('.png')).sort();
    };

    const runPages = async (files) => {
      let t = '';
      for (const f of files) {
        try {
          const x = await this._ocrImage(path.join(tmpDir, f));
          t += (t ? '\n' : '') + x;
          if (t.length >= MAX_TEXT_CHARS) break;
        } catch (_) { /* пропускаем страницу */ }
      }
      return t;
    };

    let files = await tryRender(150);
    let text = await runPages(files);
    if (String(text).replace(/\s/g, '').length < 10) {
      try {
        files = await tryRender(300);
        const text300 = await runPages(files);
        if (text300.replace(/\s/g, '').length > String(text).replace(/\s/g, '').length) text = text300;
      } catch (_) { /* 300 dpi не получился — оставляем 150 */ }
    }
    return text;
  }

  /* ── Классификация ─────────────────────────────────────────────── */
  async _classify(text) {
    const prompt = `Ты классифицируешь сканы документов компании «АСГАРД-Сервис» (тендеры, договоры, счета).
Верни ТОЛЬКО JSON без пояснений и без markdown:
{"type":"СОГЛ","title":"Доп. соглашение к договору 2026023333"}

Поля:
- type — СТРОГО одна из аббревиатур (никаких других): ${TYPE_CODES.join(', ')}
- title — краткое название документа до 5 слов: что это за документ (номер договора/счёта, контрагент если важен).

Правила:
- Если это письмо — «ПИСЬМО»; счёт на оплату — «СЧЕТ»; коммерческое предложение — «КП»; доп. соглашение — «СОГЛ»; договор — «ДОГ»; протокол — «ПРОТ»; справка — «СПРАВКА»; заявление/заявка — «ЗАЯВ»; доверенность — «ДОВЕР»; удостоверение — «УДОСТ»; паспорт — «ПАСПОРТ»; акт — «АКТ»; накладная — «НАКЛАД»; сертификат — «СЕРТИФ»; техническое задание — «ТЗ»; смета — «СМЕТА».
- Если не можешь уверенно отнести — «ПРОЧЕЕ».
- В title не пиши тип повторно («Доп. соглашение» можно — это смысл, а «СОГЛ» — нет).
- Не придумывай контрагента, если его нет в тексте.

Текст документа:
${text.slice(0, 4000)}`;

    try {
      const res = await aiProvider.complete({
        messages: [
          { role: 'system', content: 'Ты классификатор документов. Отвечаешь только JSON.' },
          { role: 'user', content: prompt },
        ],
        maxTokens: 120,
        temperature: 0,
      });
      const raw = String(res.text || '').trim();
      const json = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
      const start = json.indexOf('{');
      const end = json.lastIndexOf('}');
      if (start < 0 || end < start) return null;
      const obj = JSON.parse(json.slice(start, end + 1));
      return { type: obj.type, title: obj.title };
    } catch (e) {
      this.log?.warn?.({ err: e.message }, '[ScanOCR] классификация не удалась');
      return null;
    }
  }

  /* ── Статистика ────────────────────────────────────────────────── */
  async stats() {
    const r = await this.db.query(
      `SELECT status, COUNT(*)::int AS cnt FROM shared_drive_ocr GROUP BY status`
    );
    const byStatus = {};
    for (const row of r.rows) byStatus[row.status] = row.cnt;

    const byType = await this.db.query(
      `SELECT doc_type, COUNT(*)::int AS cnt FROM shared_drive_ocr WHERE doc_type IS NOT NULL GROUP BY doc_type ORDER BY cnt DESC`
    );

    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return {
      total,
      byStatus,
      byType: byType.rows,
      dayNow: isDayNow(),
      ...this._state,
    };
  }
}

module.exports = { ScanOcrWorker, DOC_TYPES, TYPE_CODES, isDayNow };
