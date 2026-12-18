#!/usr/bin/env node
'use strict';
/**
 * verify_mimir_contracts.js — контрактный гейт Мимира против кода роутов.
 *
 * ── Зачем (16.12.2026) ───────────────────────────────────────────────────
 * Дефект бесед 1275/1276: манифест описывал `is_final`, а роут читает
 * `finalize`. Мимир слал неверное поле, роут делал `save_draft` и отвечал
 * 200, РП читал «закрыл», карточка оставалась пустой.
 *
 * Гейт сверяет КОД и МАНИФЕСТ статически, без запуска сервера:
 *   1. Каждое поле тела у write-адреса ядра (`CORE`) реально читается
 *      роутом (`b.<поле>`, `body.<поле>`, `request.body.<поле>`, деструктуризация).
 *   2. У write-адреса ядра есть правило проверки за собой (`readback`).
 *   3. `readback.changedField` / `idFrom` ссылается на существующее поле
 *      (для finalize — `review.analysis_finalized_at`).
 *
 * Код роутов разбирает `src/services/mimir-route-contracts.js` — один
 * источник правды с инструментом `read_contract`.
 *
 * Запуск: `node tools/verify_mimir_contracts.js` (exit 0 — OK).
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'pre-deploy-no-db';

const manifest = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest.js'));
const contracts = require(path.join(ROOT, 'src', 'services', 'mimir-route-contracts.js'));

// Поля, которые уходят в путь/query, а не в тело — сверять их с телом не надо.
const PATH_KEYS = new Set(['id', 'tender_id', 'pre_tender_id', 'work_id']);

function routesBodyFields(entry) {
  const loc = contracts.locate(String(entry.method || 'GET').toUpperCase(), String(entry.path || ''));
  if (!loc) return null;
  let src = '';
  try { src = require('fs').readFileSync(loc.abs, 'utf8'); } catch (_) { return null; }
  // Блок объявления маршрута разбираем тем же парсером, что у read_contract.
  const re = new RegExp('fastify\\.' + String(entry.method || 'GET').toLowerCase()
    + '\\(\\s*[\'"]' + loc.tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\'"]');
  const m = re.exec(src);
  if (!m) return null;
  const rest = src.slice(m.index);
  const next = rest.slice(60).search(/\n\s*fastify\.(?:get|post|put|patch|delete)\(/);
  const rblock = rest.slice(0, next >= 0 ? 60 + next : Math.min(rest.length, 24000));
  return {
    fields: contracts.extractBodyFields(rblock).map((f) => f.name),
    text: rblock
  };
}

let fail = 0;
const problems = [];
function check(ok, msg) {
  if (ok) return;
  fail += 1;
  problems.push(msg);
}

const core = manifest.CORE || [];
const writeCore = core.filter((e) => e.write);

console.log('=== Контрактный гейт Мимира ===');
console.log('CORE: ' + core.length + ', write в CORE: ' + writeCore.length);

// 1. Поля тела write-адресов ядра читаются роутом.
for (const e of writeCore) {
  const fields = e.params || {};
  const names = Object.keys(fields);
  if (!names.length) {
    check(false, e.id + ': у write-адреса ядра нет описания params');
    continue;
  }
  const parsed = routesBodyFields(e);
  if (!parsed) {
    // Не нашли объявление в файле — не падаем, но сообщаем (как override).
    console.log('  INFO ' + e.id + ': объявление маршрута в файле не найдено — пропуск сверки');
    continue;
  }
  const unread = names.filter((k) => !PATH_KEYS.has(k) && !parsed.fields.includes(k));
  // ── Строгая сверка (16.12.2026, вердикт L3) ────────────────────────────
  // Раньше гейт допускал поле, если его имя просто встречается в тексте
  // блока роута (например `analysis_snapshot` в комментарии) — фиктивное
  // поле проходило. Теперь сверяем ТОЛЬКО разобранные поля тела:
  // деструктуризация `= request.body` или обращения `b.<поле>`/`request.body.<поле>`.
  // Поля, которые читаются из вложенного объекта (report_json), в манифесте
  // описываются через сам report_json, а не как отдельные верхнеуровневые ключи.
  const stillMissing = unread;
  check(stillMissing.length === 0,
    e.id + ': поля из манифеста не читаются роутом: ' + stillMissing.join(', ')
      + ' (роут читает: ' + parsed.fields.slice(0, 12).join(', ') + ')');
  console.log('  ' + (stillMissing.length ? 'FAIL ' : 'PASS ') + e.id
    + ' — полей в манифесте ' + names.length
    + ', читаются роутом: ' + parsed.fields.length);
}

// 2. У принятого write-адреса ядра есть правило read-back.
for (const e of writeCore) {
  check(!!(e.readback && typeof e.readback === 'object'),
    e.id + ': нет readback — проверка за собой обязательна для write-ядра');
}

// 3. Правила read-back ссылаются на реальное поле.
const finalize = manifest.getEntry('pm-duty.rp-review.finalize');
check(!!finalize, 'нет pm-duty.rp-review.finalize в манифесте');
if (finalize) {
  check(!!finalize.readback && finalize.readback.changedField === 'review.analysis_finalized_at',
    'finalize: readback.changedField должен быть review.analysis_finalized_at');
  check(Object.prototype.hasOwnProperty.call(finalize.params || {}, 'finalize'),
    'finalize: в params должно быть поле «finalize» (роут читает b.finalize)');
  check(!Object.prototype.hasOwnProperty.call(finalize.params || {}, 'is_final'),
    'finalize: устаревшее поле «is_final» не должно быть в params');
}
const tasksCreate = manifest.getEntry('tasks.create');
check(!!tasksCreate, 'нет tasks.create в манифесте');
if (tasksCreate) {
  check(!!tasksCreate.readback && tasksCreate.readback.mode === 'idFrom',
    'tasks.create: нет readback idFrom');
  check(Object.prototype.hasOwnProperty.call(tasksCreate.params || {}, 'deadline'),
    'tasks.create: роут читает deadline, а не due_date');
}

// 4. Новые инструменты зарегистрированы.
let toolsMod = null;
try { toolsMod = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js')); } catch (_) { toolsMod = null; }
if (toolsMod) {
  const names = (toolsMod.getToolDefinitions ? toolsMod.getToolDefinitions() : [])
    .map((t) => t.function && t.function.name);
  check(names.includes('close_analysis'), 'нет инструмента close_analysis в DEFINITIONS');
  check(names.includes('read_contract'), 'нет инструмента read_contract в DEFINITIONS');
  check(toolsMod.isWriteCall('close_analysis', {}), 'close_analysis должен требовать подтверждение');
  check(!toolsMod.isWriteCall('read_contract', {}), 'read_contract — только чтение');
}

if (fail) {
  console.log('\nПРОВАЛОВ: ' + fail);
  problems.forEach((p) => console.log(' - ' + p));
  console.log('CONTRACTS_FAILED');
  process.exit(1);
}
console.log('\nCONTRACTS_OK');
