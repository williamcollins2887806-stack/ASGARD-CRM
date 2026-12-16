#!/usr/bin/env node
'use strict';
/**
 * gen_mimir_manifest.js — генератор каталога адресов CRM для Мимира.
 *
 * ── Зачем генератор, а не ручной список (16.12.2026) ─────────────────────
 * Адресов в системе 2053. Руками их писать = вести вторую копию роутинга:
 * первая же правка UI (переименовали путь, добавили параметр) оставит
 * каталог врать. Копия разойдётся — ровно как разошлись три списка
 * `SEE_ALL_ROLES` и `ACCESS_MATRIX`.
 *
 * Поэтому адреса берутся из КОДА: из `src/index.js` — таблица
 * «файл роута → префикс», из файлов роутов — объявления
 * `fastify.<method>('<path>')`.
 *
 * ── Что делает ───────────────────────────────────────────────────────────
 *   node tools/gen_mimir_manifest.js           # перегенерировать каталог
 *   node tools/gen_mimir_manifest.js --check   # сверить с кодом (exit 1 при расхождении)
 *
 * ── Особые случаи (проверены на живом коде) ──────────────────────────────
 *   1. Один файл может быть зарегистрирован дважды с разными префиксами:
 *      `pm-duty.js` — как `/api/pm-duty` (функция `routes`, строки до 1883)
 *      и как `/api/tenders` (функция `reviewRoutes`, строки с 1883).
 *      Объявления делим по диапазону строк соответствующей функции.
 *   2. `proxies.js` объявляет роут через `fastify.route({ method, url })`,
 *      а не `fastify.get(...)` — разбираем и его.
 *   3. `invitePublic` в index.js — inline-функция `/invite/:token`; она не
 *      часть API и в каталог не идёт (это гостевой редирект).
 *
 * Генератор детерминирован: сортировка по `path` + `method`, без дат и
 * рандома. Иначе `--check` покраснеет сам по себе.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');
const INDEX_FILE = path.join(ROOT, 'src', 'index.js');
const OUT_FILE = path.join(ROOT, 'src', 'services', 'mimir-crm-catalog.gen.js');

/** Сантехника: не действие человека (выгрузки, рендеры, файлы, служебное). */
const PLUMBING_RE = /(export|download|\/pdf|\/docx|\/xlsx|render|preview|template|import|upload|\/file|stream|\/sse|webhook|ping|health|next-number|facets|\/kpi|\/status$)/i;

/**
 * Прочитать `src/index.js` и собрать список «модуль → [префиксы]».
 *
 * Возвращает массив регистраций: { file, exportName, prefix }.
 * `exportName` — что именно грузим: `default` (сам модуль) или
 * `reviewRoutes` (`pmDuty.reviewRoutes`).
 */
function readRegistrations() {
  const src = fs.readFileSync(INDEX_FILE, 'utf8');
  const out = [];

  // ВАРИАНТ А: require('./routes/X'), { prefix: '/api/Y' }
  for (const m of src.matchAll(/register\(\s*require\(['"]\.\/routes\/([a-z0-9_-]+)['"]\)\s*,\s*\{\s*prefix:\s*['"]([^'"]+)['"]/gi)) {
    out.push({ file: m[1], exportName: 'default', prefix: m[2] });
  }

  // ВАРИАНТ Б: переменная (const pmDuty = require('./routes/pm-duty')) и
  // регистрация `register(pmDuty, { prefix })` / `register(pmDuty.reviewRoutes, { prefix })`.
  const vars = new Map();
  for (const m of src.matchAll(/const\s+(\w+)\s*=\s*require\(['"]\.\/routes\/([a-z0-9_-]+)['"]\)/g)) {
    vars.set(m[1], m[2]);
  }
  for (const m of src.matchAll(/register\(\s*(\w+)\.(\w+)\s*,\s*\{\s*prefix:\s*['"]([^'"]+)['"]/g)) {
    const file = vars.get(m[1]);
    if (file) out.push({ file, exportName: m[2], prefix: m[3] });
  }
  for (const m of src.matchAll(/register\(\s*(\w+)\s*,\s*\{\s*prefix:\s*['"]([^'"]+)['"]/g)) {
    const file = vars.get(m[1]);
    if (file) out.push({ file, exportName: 'default', prefix: m[2] });
  }

  // Дедуп (одна и та же регистрация может попасть под два шаблона).
  const seen = new Set();
  return out.filter((r) => {
    const k = r.file + '|' + r.exportName + '|' + r.prefix;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Вложенные роуты, которые объявляются не в index.js, а внутри другого
 * файла роутов. Префикс у них — префикс host-файла.
 *
 * ── Почему так, а не «загрузить Fastify и спросить» ──────────────────────
 * `src/index.js` запускает `start()` при импорте, поэтому поднять инстанс в
 * генераторе нельзя без побочных эффектов. А вложенные регистрации легко
 * перечислить руками: их всего четыре, и они стабильные (проверено
 * 16.12.2026). Если появится пятая — тест `каталог ↔ код` покраснеет.
 *
 *   chat_groups.js   → await require('./huginn_ext')(fastify, …)   → /api/chat-groups
 *   permits.js       → registerImportRoutes(fastify, db)          → /api/permits
 *   pm-duty.js       → registerRpReviewCollabRoutes(fastify …)     → /api/tenders
 *   (rp-review-collab регистрируется в reviewRoutes — префикс /api/tenders)
 */
const NESTED_ROUTES = [
  { host: 'chat_groups', file: 'huginn_ext', exportName: 'default' },
  { host: 'permits', file: 'permits_import', exportName: 'default' },
  { host: 'pm-duty', file: 'rp-review-collab', exportName: 'default', hostExport: 'reviewRoutes' }
];

/** Найти функцию-обработчик в файле и её диапазон строк [start, end]. */
function findFunctionRange(src, exportName) {
  const lines = src.split('\n');
  const marker = exportName === 'default'
    ? /^(async\s+)?function\s+\w+\s*\(\s*fastify\s*\)|^const\s+\w+\s*=\s*(async\s+)?\(\s*fastify\s*\)\s*=>/m
    : new RegExp('^(async\\s+)?function\\s+' + exportName + '\\s*\\(\\s*fastify\\s*\\)', 'm');

  // Для `default` ищем первую функцию, принимающую fastify.
  let startLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (marker.test(lines[i])) { startLine = i; break; }
  }
  if (startLine < 0) return null;

  // Конец функции: строка с `}` на нулевом отступе после startLine.
  let endLine = lines.length;
  for (let i = startLine + 1; i < lines.length; i += 1) {
    if (/^\}/.test(lines[i])) { endLine = i; break; }
  }
  return { startLine, endLine };
}

/**
 * Собрать объявления роутов из файла.
 * Учитывает и `fastify.get/post/...`, и `fastify.route({ method, url })`.
 */
function readRoutes(file, exportName) {
  const full = path.join(ROUTES_DIR, file + '.js');
  if (!fs.existsSync(full)) return [];

  let src = fs.readFileSync(full, 'utf8');

  // ── Особый случай: pm-duty зарегистрирован дважды ───────────────────────
  // Один файл — две функции: default (`routes`, /api/pm-duty) и
  // `reviewRoutes` (/api/tenders). Объявления надо делить по диапазону.
  if (file === 'pm-duty') {
    const range = findFunctionRange(src, exportName);
    if (!range) return [];
    const lines = src.split('\n');
    src = lines.slice(range.startLine, range.endLine).join('\n');
  }

  const out = [];

  // Стандартная форма: fastify.get('/path', ...)
  for (const m of src.matchAll(/fastify\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) {
    out.push({ method: m[1].toUpperCase(), path: m[2] });
  }

  // Динамическая форма: fastify.route({ method: 'GET', url: '/path' })
  // (proxies.js). Метод может быть массивом.
  for (const m of src.matchAll(/fastify\.route\(\s*\{[\s\S]*?method:\s*(['"](?:get|post|put|patch|delete)['"]|\[[^\]]+\])[\s\S]*?url:\s*['"]([^'"]+)['"]/gi)) {
    const rawMethod = m[1];
    const url = m[2];
    const methods = rawMethod.startsWith('[')
      ? rawMethod.replace(/[\[\]'"]/g, '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
      : [rawMethod.replace(/['"]/g, '').toUpperCase()];
    methods.forEach((mm) => out.push({ method: mm, path: url }));
  }

  return out;
}

/** Склеить префикс и путь; `'/'` убираем, лишние слэши нормализуем. */
function joinPath(prefix, routePath) {
  const p = String(prefix || '').replace(/\/+$/, '');
  const r = String(routePath || '');
  let full = p + (r === '/' ? '' : (r.startsWith('/') ? r : '/' + r));
  full = full.replace(/\/{2,}/g, '/');
  return full || '/';
}

/** Модуль = первый сегмент после /api/ (иначе — первая часть пути). */
function moduleOf(pathname) {
  const m = String(pathname).match(/^\/api\/([^/]+)/);
  if (m) return m[1];
  const m2 = String(pathname).match(/^\/([^/]+)/);
  return m2 ? m2[1] : 'root';
}

/**
 * Вне бизнес-контура: полевой PWA, админка, игры, академия, служебное.
 * Решение заказчика 16.12.2026: каталог ведём по бизнес-контуру.
 */
function isOutOfScope(fullPath) {
  if (/^\/api\/field\//.test(fullPath)) return true;          // полевой контур
  if (/^\/api\/admin\//.test(fullPath)) return true;          // админ-система
  if (/^\/api\/gamification\//.test(fullPath)) return true;   // игры
  if (/^\/api\/oil\b/.test(fullPath)) return true;            // игра
  if (/^\/api\/client-errors\b/.test(fullPath)) return true;  // телеметрия
  if (/^\/api\/app\b/.test(fullPath)) return true;            // обновления приложения
  if (/^\/api\/webauthn\b/.test(fullPath)) return true;       // вход
  if (/^\/api\/auth\b/.test(fullPath)) return true;           // вход
  if (/^\/api\/ui-prefs\b/.test(fullPath)) return true;       // интерфейс
  if (/^\/api\/geo\b/.test(fullPath)) return true;            // гео-справочник
  if (/^\/api\/icons\b/.test(fullPath)) return true;          // спрайт
  if (/^\/api\/push\b/.test(fullPath)) return true;           // push
  if (/^\/api\/sse\b/.test(fullPath)) return true;            // поток
  if (/^\/api\/max\b/.test(fullPath)) return true;            // вебхук
  if (/^\/api\/mimir-live\b/.test(fullPath)) return true;     // голосовой live
  if (/^\/api\/dev-roadmap\b/.test(fullPath)) return true;    // dev-дашборд
  if (/^\/payment-mail\b/.test(fullPath)) return true;        // служебный
  if (/^\/cash-mail\b/.test(fullPath)) return true;
  if (/^\/tender-mail\b/.test(fullPath)) return true;
  if (/^\/tender-files\b/.test(fullPath)) return true;
  if (/^\/vacation-decision\b/.test(fullPath)) return true;
  if (/^\/invite\b/.test(fullPath)) return true;
  return false;
}

/**
 * Собрать каталог.
 * @returns {{entries: Array, stats: object}}
 */
function buildCatalog() {
  const regs = readRegistrations();
  const map = new Map();   // method + path → entry

  for (const reg of regs) {
    const routes = readRoutes(reg.file, reg.exportName);
    for (const r of routes) {
      const full = joinPath(reg.prefix, r.path);
      if (full === '/' ) continue;
      // Инлайновые/не-API пути (`/invite` и т.п.) в каталог не берём.
      if (!/^\/api\//.test(full) && !/^(cash-mail|payment-mail|tender-mail|tender-files|vacation-decision)\//.test(full)) continue;
      if (isOutOfScope(full)) continue;

      const write = r.method !== 'GET';
      const service = PLUMBING_RE.test(full);
      const key = r.method + ' ' + full;
      if (map.has(key)) continue;   // дубль одной и той же пары — оставляем первую

      map.set(key, {
        method: r.method,
        path: full,
        module: moduleOf(full),
        write,
        service,
        file: reg.file
      });
    }
  }

  // ── Вложенные роуты: префикс берём у host-файла ─────────────────────────
  for (const nested of NESTED_ROUTES) {
    // Префикс host: регистрация того же файла (или указанного экспорта).
    const hostRegs = regs.filter((x) => x.file === nested.host
      && (!nested.hostExport || x.exportName === nested.hostExport));
    const prefixes = hostRegs.length ? hostRegs.map((x) => x.prefix) : [];
    if (!prefixes.length) continue;

    for (const r of readRoutes(nested.file, nested.exportName)) {
      for (const prefix of prefixes) {
        const full = joinPath(prefix, r.path);
        if (full === '/') continue;
        if (!/^\/api\//.test(full)) continue;
        if (isOutOfScope(full)) continue;
        const key = r.method + ' ' + full;
        if (map.has(key)) continue;
        map.set(key, {
          method: r.method,
          path: full,
          module: moduleOf(full),
          write: r.method !== 'GET',
          service: PLUMBING_RE.test(full),
          file: nested.file
        });
      }
    }
  }

  const entries = Array.from(map.values()).sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.method < b.method ? -1 : 1;
  });

  const stats = {
    registrations: regs.length,
    total: entries.length,
    actions: entries.filter((e) => !e.service).length,
    service: entries.filter((e) => e.service).length,
    write: entries.filter((e) => e.write).length,
    modules: new Set(entries.map((e) => e.module)).size
  };
  return { entries, stats };
}

/** Текст сгенерированного файла (детерминированный). */
function renderCatalog(entries) {
  const lines = [];
  lines.push("'use strict';");
  lines.push('/**');
  lines.push(' * mimir-crm-catalog.gen.js — АВТОГЕНЕРИРУЕМЫЙ каталог адресов CRM.');
  lines.push(' *');
  lines.push(' * ⚠ РУКАМИ НЕ ПРАВИТЬ: файл пересобирается командой');
  lines.push(' *   node tools/gen_mimir_manifest.js');
  lines.push(' * и сверяется гейтом');
  lines.push(' *   node tools/gen_mimir_manifest.js --check');
  lines.push(' *');
  lines.push(' * Источник: объявления fastify.<method>(\'/path\') в src/routes/*.js');
  lines.push(' * плюс префиксы регистрации из src/index.js.');
  lines.push(' *');
  lines.push(' * Человеческие подписи, ограничения по ролям и пометки «необратимо»');
  lines.push(' * живут в ручном ядре — src/services/mimir-crm-manifest.js (CORE).');
  lines.push(' */');
  lines.push('');
  lines.push('module.exports = [');
  for (const e of entries) {
    lines.push('  { method: ' + JSON.stringify(e.method)
      + ', path: ' + JSON.stringify(e.path)
      + ', module: ' + JSON.stringify(e.module)
      + ', write: ' + (e.write ? 'true' : 'false')
      + ', service: ' + (e.service ? 'true' : 'false') + ' },');
  }
  lines.push('];');
  lines.push('');
  return lines.join('\n');
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const { entries, stats } = buildCatalog();
  const text = renderCatalog(entries);

  if (checkOnly) {
    if (!fs.existsSync(OUT_FILE)) {
      console.error('FAIL: каталог не сгенерирован — запусти node tools/gen_mimir_manifest.js');
      process.exit(1);
    }
    const current = fs.readFileSync(OUT_FILE, 'utf8');
    if (current !== text) {
      console.error('FAIL: каталог разошёлся с кодом роутов.');
      console.error('  Запусти: node tools/gen_mimir_manifest.js');
      console.error('  stats: ' + JSON.stringify(stats));
      process.exit(1);
    }
    console.log('OK: каталог совпадает с кодом (' + stats.total + ' адресов, ' + stats.modules + ' модулей)');
    process.exit(0);
  }

  fs.writeFileSync(OUT_FILE, text, 'utf8');
  console.log('Каталог записан: ' + path.relative(ROOT, OUT_FILE));
  console.log('  регистраций: ' + stats.registrations);
  console.log('  адресов: ' + stats.total + ' (' + stats.modules + ' модулей)');
  console.log('  действия: ' + stats.actions + ', сантехника: ' + stats.service + ', запись: ' + stats.write);
}

if (require.main === module) main();
module.exports = { buildCatalog, renderCatalog, readRegistrations, readRoutes, joinPath, moduleOf, isOutOfScope, PLUMBING_RE };
