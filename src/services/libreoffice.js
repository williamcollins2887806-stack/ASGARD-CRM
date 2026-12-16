'use strict';

/**
 * ASGARD CRM — единый запуск LibreOffice (soffice) headless.
 *
 * ── Зачем отдельный модуль (инцидент 28–29.11.2026) ──────────────────────────
 * `/usr/bin/soffice` — это shell-обёртка. Она делает `exec .../oosplash`, а тот
 * форкает уже настоящий `soffice.bin`. Поэтому `proc.kill()` убивал только
 * прямого потомка (обёртку/oosplash), а `soffice.bin` оставался жив с PPID=1.
 *
 * На проде это дало утечку: за 42 часа накопилось 195 осиротевших процессов,
 * они съели всю память (load average 198, доступно 94 МиБ) и CRM перестала
 * отвечать — грузилась только статика. Тот же таймаут с `spawnSync` оставлял
 * сироту и в синхронных вызовах.
 *
 * ── Как лечим ────────────────────────────────────────────────────────────────
 * 1. Каждый запуск получает УНИКАЛЬНЫЙ `-env:UserInstallation` (в своём
 *    временном каталоге). По нему процесс можно однозначно опознать в `cmdline`.
 * 2. Асинхронный запуск идёт в отдельной process group (`detached: true`),
 *    поэтому на таймауте убивается вся группа: обёртка → oosplash → soffice.bin.
 * 3. ВСЕГДА (и на таймауте, и в `finally`) выполняется страховочная зачистка
 *    `pkill -9 -f <уникальный профиль>` — она добивает любого потомка, даже
 *    если он ушёл в свою группу. Уникальный путь не совпадает с чужими
 *    процессами, поэтому зачистка не задевает параллельную работу.
 *
 * Модуль ничего не знает про OCR/тендеры: он только даёт безопасный примитив
 * запуска и гарантирует, что после вызова не осталось висеть процессов.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

/** Кандидаты бинаря: сначала абсолютные linux-пути, затем Windows. */
function candidateBins() {
  if (IS_WIN) {
    return [
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'soffice.exe',
      'soffice',
    ];
  }
  return ['/usr/bin/soffice', '/usr/bin/libreoffice', 'soffice', 'libreoffice'];
}

/** Экранирование расширенного regex для `pkill -f`. */
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Добить все процессы LibreOffice, у которых в `cmdline` есть `marker`
 * (обычно путь уникального профиля или временного каталога).
 *
 * @param {string} marker
 * @returns {number} сколько процессов реально убито (0, если никого)
 */
function sweepByMarker(marker) {
  if (IS_WIN || !marker) return 0;
  try {
    const r = spawnSync('pkill', ['-9', '-f', escapeRegex(marker)], {
      encoding: 'utf8',
      timeout: 5000,
    });
    return r.status === 0 ? 1 : 0;
  } catch (_) {
    return 0;
  }
}

/** Найти бинарь LibreOffice (кэшируется). Возвращает null, если нет. */
let _binCache;
function findBinarySync(timeoutMs = 5000) {
  if (_binCache !== undefined) return _binCache;
  _binCache = null;
  for (const b of candidateBins()) {
    try {
      const r = spawnSync(b, ['--version'], { timeout: timeoutMs, encoding: 'utf8' });
      if (!r.error && r.status === 0) { _binCache = b; break; }
    } catch (_) { /* пробуем следующий */ }
  }
  return _binCache;
}

/**
 * Асинхронный запуск soffice в отдельной process group.
 * На таймауте убивает ВСЮ группу и дополнительно зачищает по `sweepMarker`.
 *
 * @returns {Promise<{status:number|null, stdout:string, stderr:string, timedOut?:boolean, error?:boolean}>}
 */
function runSoffice(bin, args, { timeoutMs = 90000, env = process.env, sweepMarker = null } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let stdout = '';
    let stderr = '';
    let proc;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env });
    } catch (_) {
      resolve({ status: null, stdout, stderr, error: true });
      return;
    }

    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (sweepMarker) sweepByMarker(sweepMarker);
      resolve(res);
    };

    const killGroup = () => {
      // Отрицательный pid = вся process group (обёртка → oosplash → soffice.bin).
      try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) { /* группы нет */ }
      try { proc.kill('SIGKILL'); } catch (_) { /* уже умер */ }
    };

    const timer = setTimeout(() => {
      killGroup();
      finish({ status: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    if (timer.unref) timer.unref();

    proc.stdout?.on('data', (d) => { stdout += d; });
    proc.stderr?.on('data', (d) => { stderr += d; });
    proc.on('error', () => finish({ status: null, stdout, stderr, error: true }));
    proc.on('close', (code) => finish({ status: code, stdout, stderr }));
  });
}

/**
 * Синхронный запуск soffice. `spawnSync` с таймаутом убивает только прямой
 * потомок, поэтому сразу после него ОБЯЗАТЕЛЬНО зачищаем по `sweepMarker`.
 * Возвращает `timedOut: true`, если процесс не уложился в таймаут.
 */
function runSofficeSync(bin, args, { timeoutMs = 90000, env = process.env, sweepMarker = null } = {}) {
  let r;
  try {
    r = spawnSync(bin, args, { timeout: timeoutMs, encoding: 'utf8', env, windowsHide: true });
  } catch (e) {
    if (sweepMarker) sweepByMarker(sweepMarker);
    return { status: null, stdout: '', stderr: String(e && e.message), error: true };
  } finally {
    // Даже если потомок остался жив после таймаута spawnSync — добиваем.
    if (sweepMarker) sweepByMarker(sweepMarker);
  }
  const timedOut = !!(r && r.error && (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGKILL'))
    || (r && r.signal === 'SIGTERM');
  return {
    status: r ? r.status : null,
    stdout: (r && r.stdout) || '',
    stderr: (r && r.stderr) || (r && r.error ? r.error.message : ''),
    timedOut,
    error: !!(r && r.error),
  };
}

/**
 * Создать временный каталог с уникальным профилем LibreOffice.
 * Возвращает { dir, profile, marker } — `marker` для sweepByMarker.
 */
function makeTmpProfile(prefix = 'lo-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const profile = path.join(dir, 'prof');
  fs.mkdirSync(profile, { recursive: true });
  return { dir, profile, marker: profile };
}

/** Аргументы, общие для всех вызовов: профиль + безопасные флаги. */
function baseArgs(profile) {
  return [
    '--headless', '--norestore', '--nolockcheck',
    `-env:UserInstallation=file://${String(profile).replace(/\\/g, '/')}`,
  ];
}

module.exports = {
  candidateBins,
  findBinarySync,
  sweepByMarker,
  runSoffice,
  runSofficeSync,
  makeTmpProfile,
  baseArgs,
  IS_WIN,
};
