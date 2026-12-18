'use strict';
/**
 * shared-drive-fs.js — единый доступ к общей папке офиса (\\192.168.22.10\WorkFolder).
 *
 * ── Зачем отдельный сервис ────────────────────────────────────────────────
 * Общая папка доступна и из UI (`src/routes/shared-drive.js`), и Мимиру
 * (`src/services/mimir-agent-tools.js`). Jail пути (realpath + запрет «..»,
 * NUL и абсолютных) и список рабочих ролей должны быть ОДНИ на обоих: две
 * копии неизбежно разойдутся, и дыра появится в слабейшей.
 *
 * Сам FUSE-мост (asgard-share) монтирует шару в ROOT. Листинг каталогов идёт
 * через SMB-мост (`smb-bridge.js`), чтение/запись — через FUSE.
 */

const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');

const ROOT = path.resolve(process.env.SHARED_DRIVE_ROOT || '/mnt/asgard-fuse/192.168.22.10/WorkFolder');

/** Рабочие роли CRM: те же, что в UI общей папки (`public/assets/js/shared-drive.js`). */
const ALL_ROLES = Object.freeze([
  'ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'BUH', 'HR', 'HR_MANAGER', 'PROC',
  'WAREHOUSE', 'CHIEF_ENGINEER', 'OFFICE_MANAGER',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'
]);

/** Чтение и запись — все рабочие роли (решение заказчика 17.12.2026). */
function canAccessRole(role) {
  return ALL_ROLES.includes(String(role || '').toUpperCase());
}

/** Управление индексом (переиндексация/стоп) — по-прежнему только ADMIN и офис-менеджер. */
function canManageIndexRole(role) {
  const r = String(role || '').toUpperCase();
  return r === 'ADMIN' || r === 'OFFICE_MANAGER';
}

function httpError(code, message) {
  const e = new Error(message);
  e.statusCode = code;
  return e;
}

/**
 * Превращает путь в абсолютный внутри ROOT.
 *
 * @param {string} userPath — относительный путь как его видит человек
 * @param {{allowMissing?:boolean}} [opts] — разрешить несуществующий конечный
 *   файл (для создания/перезаписи): тогда проверяется jail родительской папки.
 * @returns {Promise<{abs:string, rel:string}>}
 */
async function resolveSafe(userPath, opts) {
  const o = opts || {};
  const raw = String(userPath == null ? '' : userPath);
  if (raw.includes('\0')) throw httpError(400, 'Некорректный путь');

  const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = clean.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) throw httpError(400, 'Выход за пределы папки запрещён');

  const abs = path.join(ROOT, ...segments);
  const rel = segments.join('/');

  // ЯВНЫЙ JAIL БЕЗ realpath (дефект 17.12.2026).
  //
  // Было: fs.realpath(abs) на каждый запрос. Через FUSE (smbnetfs) realpath —
  // это lstat КАЖДОГО сегмента пути по сети: на глубине 5 при плохом VPN
  // выходило 19 секунд на один запрос. Страница «зависала» на листинге.
  //
  // Jail и так держится на нормализации пути: сегменты не содержат «..»,
  // NUL отсечён, мы склеиваем от ROOT. Симлинков на шаре нет (Windows-шара
  // их не отдаёт в FUSE как реальные ссылки), поэтому realpath — избыточная
  // страховка, которая стоила секунд на каждый запрос.
  //
  // Оставляем ОДНУ проверку: ROOT не должен быть гоняемым через realpath
  // каждый раз — кэшируем его realpath на 60 секунд.
  const realRoot = await _realRootCached();
  const relCheck = path.relative(realRoot, abs);
  let absCanon = abs;
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    // Windows: ROOT может быть задан коротким путём 8.3 (C:\Users\NIKITA~1\...),
    // а realpath отдаёт длинный (C:\Users\Nikita-ASGARD\...). Тогда
    // path.relative(realRoot, abs) даёт «..» на ровном месте и jail ложно
    // отказывает. Второй вариант — тот же путь, собранный от realRoot:
    // сегменты уже прошли фильтр «..»/NUL, поэтому это ровно та же точка
    // внутри корня, только в каноническом виде.
    absCanon = path.join(realRoot, ...segments);
    const relReal = path.relative(realRoot, absCanon);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw httpError(400, 'Выход за пределы папки запрещён');
    }
  }

  // abs возвращаем каноническим (от realRoot): на Windows ROOT может быть
  // коротким 8.3-путём, а вызывающий код и тесты сверяют путь с realpath.
  // Это та же точка внутри корня — сегменты «..»/NUL уже отсечены.
  // Проверка существования через FUSE-stat стоит 3–7 с (17.12.2026: джиттер
  // VPN 63–219 мс, каждый stat = roundtrip). Горячие роуты shared-drive
  // проверяют существование через SMB2 QUERY_INFO (200 мс) и передают
  // skipStat:true. Остальные вызывающие (Мимир, ops) сохраняют прежнее
  // поведение: без allowMissing несуществующий путь = 404.
  if (!o.allowMissing && !o.skipStat) {
    try {
      await fs.stat(absCanon);
    } catch (e) {
      if (e.code === 'ENOENT') throw httpError(404, 'Не найдено');
      throw e;
    }
  }
  return { abs: absCanon, rel, absCanon };
}

// Кэш realpath корня: он не меняется, а FUSE-вызов стоит ~2 с.
let _realRootCache = { at: 0, val: null };
async function _realRootCached() {
  const now = Date.now();
  if (_realRootCache.val && now - _realRootCache.at < 60000) return _realRootCache.val;
  let v;
  try { v = await fs.realpath(ROOT); } catch (_) { v = ROOT; }
  _realRootCache = { at: now, val: v };
  return v;
}

/** Существует ли путь (без выброса). */
function exists(p) {
  try { return fsSync.existsSync(p); } catch (_) { return false; }
}

/** Записать файл атомарно (через временный файл рядом). */
async function writeFileAtomic(abs, buffer) {
  const tmp = `${abs}.crm-part-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, abs);
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}

module.exports = {
  ROOT,
  ALL_ROLES,
  canAccessRole,
  canManageIndexRole,
  resolveSafe,
  exists,
  writeFileAtomic,
  httpError
};
