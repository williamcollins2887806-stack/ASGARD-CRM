'use strict';
/**
 * Песочница файлов агента (этап 0л, 23.11.2026).
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * В Cursor агент создаёт файлы на машине пользователя. Здесь он работает на
 * сервере СРМ, поэтому файлы создаёт в своей папке: `agent_files/{user_id}/`.
 * РП просит «сохрани отчёт в файл», «сделай Excel», «приложи к тендеру» —
 * без этого инструмента агент мог только показать текст в чате.
 *
 * ── Почему отдельный сервис, а не в agent-tools ──────────────────────────
 * Защита пути — то место, где ошибиться дороже всего: одна неверная ветка
 * (`../`, абсолютный путь, симлинк) отдаёт чтение `.env` или чужой папки.
 * Здесь она в одном месте, покрыта тестами и переиспользуется всеми
 * девятью инструментами.
 *
 * ── Границы ──────────────────────────────────────────────────────────────
 * • корень: `agent_files/{uid}` — за него выхода нет ни одним способом;
 * • запрещены имена-секреты (`.env`, `*.key`, `*.pem`, `id_rsa`);
 * • лимит файла 50 МБ, лимит файлов 500 на пользователя;
 * • удаление — в корзину (`.trash`), не насовсем: РП может ошибиться.
 */

const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');

/** Корень песочницы. Считается от файла, а не от cwd: сервис запускают по-разному. */
const AGENT_ROOT = path.resolve(__dirname, '..', '..', 'agent_files');

const MAX_FILE_BYTES = 50 * 1024 * 1024;   // 50 МБ
const MAX_FILES_PER_USER = 500;
const TRASH_DIR = '.trash';

/** Имена и расширения, которые нельзя ни читать, ни создавать. */
const FORBIDDEN_NAMES = ['.env', '.env.local', '.env.production'];
const FORBIDDEN_EXT = ['.key', '.pem', '.p12', '.pfx', '.jks'];
const FORBIDDEN_EXACT = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.npmrc', '.netrc'];

/** Разрешённые расширения для создания (остальное — отказ). */
const WRITABLE_EXT = ['.txt', '.csv', '.md', '.json', '.html', '.xml',
  '.xlsx', '.docx', '.pdf', '.png', '.jpg', '.jpeg', '.svg', '.log'];

/**
 * Привести путь к безопасному абсолютному внутри песочницы пользователя.
 *
 * Проверки идут ДО любой файловой операции. Порядок важен: сначала
 * нормализация (`..` схлопывается), потом проверка префикса, потом реальный
 * путь через `realpath` для существующих файлов — так ловится симлинк,
 * указывающий наружу.
 *
 * @param {number|string} uid — id пользователя
 * @param {string} rel — путь от корня песочницы
 * @param {{allowRoot?:boolean, mustExist?:boolean}} [opts]
 * @returns {Promise<{ok:true, abs:string, rel:string}|{ok:false, error:string}>}
 */
async function safePath(uid, rel, opts) {
  const o = opts || {};
  // ── uid проверяем строго (дефект, найденный тестом S19) ─────────────────
  // Раньше стояло `String(uid).replace(/[^0-9]/g,'')`: `'../12'` превращался
  // в `'12'`, и злоумышленник получал папку ДРУГОГО пользователя. Чистим не
  // «выковыривая цифры», а принимая только целое число.
  const rawUid = String(uid == null ? '' : uid).trim();
  if (!/^\d+$/.test(rawUid)) {
    return { ok: false, error: 'не определён пользователь — песочница недоступна' };
  }
  const userId = String(Number(rawUid));
  if (!userId || userId === '0' || userId === 'NaN') {
    return { ok: false, error: 'не определён пользователь — песочница недоступна' };
  }

  const base = path.join(AGENT_ROOT, userId);
  const raw = String(rel == null ? '' : rel).replace(/\\/g, '/').trim();

  // Абсолютный путь и диск Windows — сразу отказ: это не «относительно папки».
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    return { ok: false, error: 'путь должен быть относительным — абсолютные запрещены' };
  }
  // Нулевой байт — попытка обрезать строку на уровне C.
  if (raw.indexOf('\u0000') >= 0) return { ok: false, error: 'некорректный путь' };

  const abs = path.resolve(base, raw || '.');

  // 1. Выход за корень. `startsWith(base + sep)` — не `startsWith(base)`,
  //    иначе `/agent_files/12` пропустил бы `/agent_files/123`.
  const relCheck = path.relative(base, abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, error: 'путь вне рабочей папки — выход за пределы запрещён' };
  }
  if (!raw && !o.allowRoot) return { ok: false, error: 'нужен путь внутри рабочей папки' };

  // 2. Имя файла: секреты и запрещённые расширения.
  const baseName = path.basename(abs).toLowerCase();
  if (FORBIDDEN_EXACT.indexOf(baseName) >= 0) {
    return { ok: false, error: 'файл «' + baseName + '» относится к секретам — доступ запрещён' };
  }
  if (FORBIDDEN_NAMES.indexOf(baseName) >= 0 || /^\.env(\..*)?$/.test(baseName)) {
    return { ok: false, error: 'файлы окружения запрещены — в них ключи доступа' };
  }
  const ext = path.extname(baseName);
  if (FORBIDDEN_EXT.indexOf(ext) >= 0) {
    return { ok: false, error: 'файлы «' + ext + '» (ключи и сертификаты) запрещены' };
  }
  // Скрытые каталоги кроме корзины: `.git` и подобное.
  //
  // ── Правка 24.11.2026 (живой прогон) ────────────────────────────────────
  // Раньше `path: '.'` отвергался как «скрытые файлы и папки запрещены»:
  // сегмент `.` начинается с точки. Но `.` — это ТЕКУЩАЯ папка, а не
  // скрытая: модель естественно пишет «list_dir path='.'» и получала
  // отказ на пустом месте. `'..'` по-прежнему запрещён (выход вверх).
  const segs = raw.split('/').filter(Boolean);
  if (segs.indexOf('..') >= 0) {
    return { ok: false, error: 'переход вверх (..) запрещён — выход за рабочую папку' };
  }
  const hidden = segs
    .filter((seg) => seg !== '.' && seg !== '/')
    .some((seg) => seg.startsWith('.') && seg !== TRASH_DIR);
  if (hidden) return { ok: false, error: 'скрытые файлы и папки запрещены' };

  // 3. Симлинки наружу: проверяем РЕАЛЬНЫЙ путь существующего объекта.
  const exists = await pathExists(abs);
  if (exists) {
    try {
      const real = await fsp.realpath(abs);
      const realBase = await fsp.realpath(base);
      const realRel = path.relative(realBase, real);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return { ok: false, error: 'симлинк ведёт за пределы рабочей папки — запрещено' };
      }
    } catch (_) { /* не смогли — считаем путём как есть */ }
  } else if (o.mustExist) {
    return { ok: false, error: 'файл не найден: ' + (raw || 'корень') };
  }

  return { ok: true, abs, rel: (raw || '.').replace(/^\/+|\/+$/g, '') };
}

/** Есть ли путь (файл или папка). */
async function pathExists(p) {
  try { await fsp.access(p); return true; } catch (_) { return false; }
}

/** Создать корень песочницы и папку пользователя. */
async function ensureUserDir(uid) {
  const rawUid = String(uid == null ? '' : uid).trim();
  // Та же строгая проверка, что в safePath: «выковыривать цифры» нельзя.
  if (!/^\d+$/.test(rawUid)) throw new Error('не определён пользователь');
  const userId = String(Number(rawUid));
  if (!userId || userId === '0') throw new Error('не определён пользователь');
  const base = path.join(AGENT_ROOT, userId);

  // ── EACCES (пакет F / аудит 1248, 1226) ────────────────────────────────
  // На проде `agent_files` иногда принадлежит root, а сервис — ubuntu.
  // mkdir падает с permission denied; модель тогда уходит в write_agent_file
  // или врёт «файл готов». Сначала mkdir, при EACCES — chmod корня и повтор;
  // если снова отказ — явная подсказка chown, без молчаливого «не удалось».
  try {
    await fsp.mkdir(AGENT_ROOT, { recursive: true });
  } catch (e) {
    if (e && (e.code === 'EACCES' || e.code === 'EPERM')) {
      try { await fsp.chmod(AGENT_ROOT, 0o775); } catch (_) { /* нет прав — ниже */ }
    } else if (e && e.code !== 'EEXIST') {
      throw e;
    }
  }
  try {
    await fsp.mkdir(base, { recursive: true });
  } catch (e) {
    if (e && (e.code === 'EACCES' || e.code === 'EPERM')) {
      try { await fsp.chmod(AGENT_ROOT, 0o775); } catch (_) { /* ignore */ }
      try {
        await fsp.mkdir(base, { recursive: true });
      } catch (e2) {
        const err = new Error(
          'EACCES: нет прав создать «' + base + '». '
          + 'На сервере: chown -R ubuntu:ubuntu agent_files && chmod -R u+rwX agent_files '
          + '(процесс asgard-crm работает под ubuntu). '
          + 'Исходная ошибка: ' + String((e2 && e2.message) || e.message || e)
        );
        err.code = 'EACCES';
        throw err;
      }
    } else {
      throw e;
    }
  }
  // ── root-owned пустые uid-папки (Путков / 3465, 10.12.2026) ────────────
  // Папка уже существовала как root:root 755 (создал посторонний node под
  // root). mkdir «успешен», chmod молча падает, writeFile → EACCES.
  // Если процесс сам root — сразу отдаём ubuntu; иначе пробуем chmod и
  // проверяем запись пробником.
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      try {
        const { execFileSync } = require('child_process');
        const uidStr = String(execFileSync('id', ['-u', 'ubuntu'], { encoding: 'utf8' })).trim();
        const gidStr = String(execFileSync('id', ['-g', 'ubuntu'], { encoding: 'utf8' })).trim();
        const u = Number(uidStr);
        const g = Number(gidStr);
        if (Number.isFinite(u) && Number.isFinite(g)) {
          await fsp.chown(base, u, g);
          try { await fsp.chown(AGENT_ROOT, u, g); } catch (_) { /* ignore */ }
        }
      } catch (_) { /* id/chown недоступны — ниже probe */ }
    }
  } catch (_) { /* ignore */ }
  try { await fsp.chmod(base, 0o775); } catch (_) { /* чужой владелец */ }

  const probe = path.join(base, '.write_probe_' + process.pid);
  try {
    await fsp.writeFile(probe, 'ok');
    await fsp.unlink(probe).catch(() => {});
  } catch (e) {
    const err = new Error(
      'EACCES: папка «' + base + '» есть, но писать нельзя '
      + '(часто владелец root от чужого node-процесса). '
      + 'На сервере: chown -R ubuntu:ubuntu agent_files && chmod -R u+rwX agent_files. '
      + 'Ошибка: ' + String((e && e.message) || e)
    );
    err.code = 'EACCES';
    throw err;
  }
  return base;
}

/**
 * Сколько файлов у пользователя (без корзины) — для лимита.
 * Считаем рекурсивно, но с потолком: при 500 лимите обход прекращается.
 */
async function countFiles(dir, limit) {
  let n = 0;
  const walk = async (d) => {
    let list = [];
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      if (n >= limit) return;
      // Корзину не считаем на ЛЮБОМ уровне, а не только в корне: раньше
      // проверка стояла до `isDirectory`, но `.trash` мог появиться и во
      // вложенной папке — тогда удалённые файлы занимали лимит (дефект S16).
      if (e.name === TRASH_DIR) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      n += 1;
    }
  };
  await walk(dir);
  return n;
}

/** Проверить размер буфера перед записью. */
function checkSize(bytes) {
  const n = Number(bytes) || 0;
  if (n > MAX_FILE_BYTES) {
    return {
      ok: false,
      error: 'файл ' + (n / 1048576).toFixed(1) + ' МБ больше лимита '
        + (MAX_FILE_BYTES / 1048576) + ' МБ — сократите данные'
    };
  }
  return { ok: true };
}

/** Расширение разрешено для создания? */
function isWritableExt(name) {
  return WRITABLE_EXT.indexOf(path.extname(String(name || '')).toLowerCase()) >= 0;
}

module.exports = {
  AGENT_ROOT,
  MAX_FILE_BYTES,
  MAX_FILES_PER_USER,
  TRASH_DIR,
  WRITABLE_EXT,
  safePath,
  ensureUserDir,
  countFiles,
  checkSize,
  isWritableExt,
  pathExists
};
