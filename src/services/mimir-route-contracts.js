'use strict';
/**
 * mimir-route-contracts.js — структурный контракт адреса CRM по коду роута.
 *
 * ── Зачем (16.12.2026) ───────────────────────────────────────────────────
 * Мимир не видит кода, поэтому угадывает поля запроса. Так родился дефект
 * `is_final` вместо `finalize` (беседы 1275/1276): манифест описывал одно,
 * роут читал другое, сервер отвечал 200, РП читал «закрыл», карточка пустая.
 *
 * Решение заказчика: Мимир может ЧИТАТЬ код для понимания контракта и
 * логики проверок, но НЕ изменять его и НЕ выводить исходный код РП.
 * Здесь — только структурная сводка: метод, путь, какие поля читает тело,
 * какие строковые литералы сравниваются с полем (энамы), роли из
 * requireRoles/requirePermission, какие коды ошибок и сообщения роут шлёт.
 *
 * ── Откуда берётся файл ───────────────────────────────────────────────────
 * Тот же путь, что у генератора каталога: `tools/gen_mimir_manifest.js`
 * знает «метод + полный путь → файл роута». Повторно не парсим роутинг.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');

let GEN = null;
function gen() {
  if (GEN) return GEN;
  try { GEN = require(path.join(ROOT, 'tools', 'gen_mimir_manifest.js')); }
  catch (_) { GEN = null; }
  return GEN;
}

/** Найти файл роута и его локальный путь для полного пути манифеста. */
function locate(method, fullPath) {
  const g = gen();
  if (!g) return null;
  // Ищем по объявлениям: у генератора есть buildCatalog с полем file и path.
  // file = имя без .js (как в index.js: require('./routes/tasks')).
  let entries = [];
  try { entries = g.buildCatalog().entries || []; } catch (_) { entries = []; }
  const hit = entries.find((e) => e.method === String(method).toUpperCase()
    && e.path === fullPath);
  if (!hit) return null;
  const regs = g.readRegistrations();
  const reg = regs.find((r) => r.file === hit.file) || null;
  if (!reg) return null;
  // Хвост пути без префикса регистрации.
  let tail = fullPath;
  const pref = String(reg.prefix || '').replace(/\/+$/, '');
  if (pref && fullPath.indexOf(pref) === 0) tail = fullPath.slice(pref.length) || '/';
  return { file: hit.file, tail, abs: path.join(ROUTES_DIR, hit.file + '.js') };
}

/** Найти в исходнике блок объявления конкретного маршрута. */
function routeBlock(src, method, tail) {
  const re = new RegExp('fastify\\.' + String(method).toLowerCase()
    + '\\(\\s*[\'"]' + tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\'"]', 'g');
  const m = re.exec(src);
  if (!m) return '';
  // Блок до следующего fastify.<method>( объявления на том же уровне или +8000 символов.
  const rest = src.slice(m.index);
  const next = rest.slice(60).search(/\n\s*fastify\.(?:get|post|put|patch|delete)\(/);
  const end = next >= 0 ? 60 + next : Math.min(rest.length, 24000);
  return rest.slice(0, Math.min(end, 24000));
}

/** Уникальные строковые литералы, с которыми сравниваются поля блока. */
function extractEnums(block, fields) {
  const out = {};
  // Убираем `typeof x === 'string'` — это проверка типа, а не значение поля.
  const clean = block.replace(/typeof\s+[a-zA-Z_$][\w$.]*\s*===?\s*['"][a-z]+['"]/g, '');
  for (const f of fields) {
    const vals = new Set();
    const re = new RegExp('\\b(?:b|body)\\s*\\.\\s*' + f + '\\s*===?\\s*[\'"]([^\'"]{1,40})[\'"]', 'g');
    let m;
    while ((m = re.exec(clean))) vals.add(m[1]);
    // также сравнение через переменную после деструктуризации: decision === 'reject'
    const re2 = new RegExp('\\b' + f + '\\s*===?\\s*[\'"]([^\'"]{1,40})[\'"]', 'g');
    while ((m = re2.exec(clean))) vals.add(m[1]);
    if (vals.size) out[f] = Array.from(vals).slice(0, 12);
  }
  return out;
}

/** Роли из preHandler блока. */
function extractRoles(block) {
  const roles = new Set();
  const re = /requireRoles\(\s*\[([^\]]{0,600})\]/g;
  let m;
  while ((m = re.exec(block))) {
    for (const s of m[1].matchAll(/['"]([A-Z_]{2,30})['"]/g)) roles.add(s[1]);
  }
  const re2 = /requireRoles\(\s*([A-Z_]{2,30})\b/g;
  while ((m = re2.exec(block))) roles.add(m[1]);
  const perm = [];
  const re3 = /requirePermission\(\s*['"]([a-z_]+)['"]\s*,\s*['"]([a-z_]+)['"]\s*\)/g;
  while ((m = re3.exec(block))) perm.push(m[1] + ':' + m[2]);
  return { roles: Array.from(roles), perm: Array.from(new Set(perm)) };
}

/**
 * Поля тела, которые читает роут.
 * Источники:
 *   const { a, b, c } = request.body || {}   (или b = request.body)
 *   b.field / body.field
 */
function extractBodyFields(block) {
  const fields = new Map();

  // 1) деструктуризация `= request.body || {}` (в т.ч. многострочная)
  const re = /(?:const|let|var)\s*\{([^}]{0,1200})\}\s*=\s*(?:request\.body|b|body)\b/g;
  let m;
  while ((m = re.exec(block))) {
    const inner = m[1];
    inner.split(',').forEach((part) => {
      const p = part.trim();
      if (!p) return;
      // `name: alias`, `name = default`, `name`
      const name = p.split(':')[0].split('=')[0].trim().replace(/\/\/.*$/, '').trim();
      if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) && !/^request$/.test(name)) {
        fields.set(name, fields.get(name) || { name, required: null, enum: null });
      }
    });
  }
  // 2) обращения b.field / body.field / request.body.field
  const re2 = /\b(?:b|body|request\.body)\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)/g;
  while ((m = re2.exec(block))) {
    const n = m[1];
    if (['body', 'query', 'params', 'user', 'headers'].includes(n)) continue;
    if (!fields.has(n)) fields.set(n, { name: n, required: null, enum: null });
  }
  return Array.from(fields.values());
}

/** Обязательные поля: if (!field) return 400 или reply.code(400) рядом. */
function extractRequired(block, fields) {
  for (const f of fields) {
    const esc = f.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('if\\s*\\(\\s*!\\s*' + esc + '\\b[^)]*\\)[\\s\\S]{0,120}?400');
    if (re.test(block)) { f.required = true; }
    const re2 = new RegExp('!' + esc + '\\b[^\\n]{0,80}return reply\\.code\\(400\\)');
    if (re2.test(block)) f.required = true;
  }
}

/** Коды ошибок и сообщения из блока. */
function extractErrors(block) {
  const out = [];
  const re = /reply\.code\((\d{3})\)\.send\(\s*\{([\s\S]{0,400}?)\}\s*\)/g;
  let m;
  let n = 0;
  while ((m = re.exec(block)) && n < 12) {
    n += 1;
    const code = Number(m[1]);
    const obj = m[2];
    const errM = obj.match(/error\s*:\s*['"`]([^'"`]{0,160})['"`]/);
    const codeM = obj.match(/code\s*:\s*['"]([A-Z_]{2,40})['"]/);
    const msg = errM ? errM[1] : '';
    if (!msg && !codeM) continue;
    out.push({ status: code, code: codeM ? codeM[1] : '', error: msg });
  }
  return out.slice(0, 12);
}

/** Человеческая сводка контракта (без исходного кода!). */
function describe(entry) {
  const method = String(entry.method || 'GET').toUpperCase();
  const fullPath = String(entry.path || '');
  const loc = locate(method, fullPath);
  const lines = [];
  lines.push('Контракт: ' + (entry.label || entry.id || fullPath));
  lines.push('  ' + method + ' ' + fullPath + (entry.write ? ' — ИЗМЕНЯЕТ данные' : ' — чтение'));
  if (entry.params && Object.keys(entry.params).length) {
    lines.push('  Параметры из манифеста: '
      + Object.keys(entry.params).map((k) => k + ' (' + entry.params[k] + ')').join('; '));
  }
  if (!loc) {
    lines.push('  Файл роута не найден по каталогу — контракт из кода недоступен.');
    return lines.join('\n');
  }

  let src = '';
  try { src = fs.readFileSync(loc.abs, 'utf8'); } catch (_) { src = ''; }
  const block = src ? routeBlock(src, method, loc.tail) : '';
  if (!block) {
    lines.push('  Объявление маршрута в файле не найдено — контракт из кода недоступен.');
    return lines.join('\n');
  }

  const fields = extractBodyFields(block);
  extractRequired(block, fields);
  const enums = extractEnums(block, fields.map((f) => f.name));
  for (const f of fields) { if (enums[f.name]) f.enum = enums[f.name].join(' | '); }

  if (method !== 'GET' && fields.length) {
    lines.push('  Поля тела, которые читает роут:');
    for (const f of fields) {
      lines.push('    - ' + f.name
        + (f.required ? ' [обязательное]' : '')
        + (f.enum ? ' — значения: ' + f.enum : ''));
    }
  } else if (method === 'GET') {
    lines.push('  Тело не читается (GET). Параметры — в пути и строке запроса.');
  } else if (!fields.length) {
    lines.push('  Тело роут не разбирает по полям (или читает иначе).');
  }

  const roles = extractRoles(block);
  if (roles.roles.length) lines.push('  Роли (requireRoles): ' + roles.roles.join(', '));
  if (roles.perm.length) lines.push('  Права (requirePermission): ' + roles.perm.join(', '));

  const errs = extractErrors(block);
  if (errs.length) {
    lines.push('  Ошибки роута:');
    for (const e of errs) {
      lines.push('    - ' + e.status + (e.code ? ' ' + e.code : '') + (e.error ? ': ' + e.error : ''));
    }
  }

  lines.push('  Исходный код не выдаётся: только структура контракта.');
  return lines.join('\n');
}

module.exports = { describe, locate, extractBodyFields, extractRoles, extractErrors, extractEnums };
