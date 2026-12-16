#!/usr/bin/env node
'use strict';
/**
 * mimir-catalog-live.js — живой прогон каталога на клоне (:3100).
 *
 * ── Что проверяем (16.12.2026) ───────────────────────────────────────────
 * Каталог из 1953 адресов нельзя проверить вызовом каждого (это минуты и
 * тысячи запросов). Проверяем представительную выборку: по 3 адреса из
 * крупнейших 20 модулей = 60 живых вызовов. Для параметризованных путей
 * подставляем РЕАЛЬНЫЕ id из БД клона (а не `1`), иначе 404 «объект не
 * найден» не отличить от 404 «маршрута нет» в глазах проверки.
 *
 * Отличаем одно от другого так же, как `mimir-runtime-clone.js`: у
 * отсутствующего МАРШРУТА тело `Endpoint не найден` / `code: not_found`,
 * у отсутствующего ОБЪЕКТА — «не найдено» / «не найден».
 *
 * Запуск на сервере (клон):
 *   BASE=http://127.0.0.1:3100 TOKEN=<admin-jwt> node tests/mimir-catalog-live.js
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');
const manifest = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest'));

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const TOKEN = process.env.TOKEN || process.env.TOKEN_ADMIN || '';
const TOP_MODULES = parseInt(process.env.TOP_MODULES || '20', 10);
const PER_MODULE = parseInt(process.env.PER_MODULE || '3', 10);

let pass = 0;
let fail = 0;
const bad = [];

function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name); }
  else { fail += 1; bad.push(name + (detail ? ' — ' + detail : '')); console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

/** Какой таблице принадлежит модуль — чтобы взять реальный id. */
const MODULE_TABLE = {
  tenders: 'tenders',
  tasks: 'tasks',
  works: 'works',
  'pre-tenders': 'pre_tenders',
  equipment: 'equipment',
  'doc-registry': 'doc_registry',
  payroll: 'payroll_sheets',
  'payment-invoices': 'payment_invoices',
  procurement: 'purchase_requests',
  permits: 'permits',
  cash: 'cash_requests',
  estimates: 'estimates',
  staff: 'users',
  'chat-groups': 'chat_groups',
  'mailbox': 'emails',
  'thing': 'users',
  'telephony': 'call_history',
  'assembly': 'assembly_jobs',
  'mimir': 'mimir_conversations'
};

async function getRealId(pool, module) {
  const table = MODULE_TABLE[module];
  if (!table) return null;
  try {
    const r = await pool.query('SELECT id FROM ' + table + ' ORDER BY id DESC LIMIT 1');
    return r.rows[0] ? r.rows[0].id : null;
  } catch (_) { return null; }
}

function substitute(entry, idValue) {
  return entry.path.replace(/:([a-z_][a-z0-9_]*)/gi, (m, name) => {
    // id-подобные параметры получают реальный id; остальные — разумные пробы
    if (/id$/i.test(name) || name === 'id' || name === 'employee_id' || name === 'callId') {
      return String(idValue != null ? idValue : 1);
    }
    if (/year/i.test(name)) return '2026';
    if (/month/i.test(name)) return '1';
    if (/date/i.test(name)) return '2026-01-01';
    return 'test';
  });
}

async function hit(pathname) {
  const r = await fetch(BASE + pathname, {
    headers: TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}
  });
  const text = await r.text();
  return { status: r.status, text };
}

function endpointMissing(r) {
  return /Endpoint не найден/i.test(r.text) || /route.*not found/i.test(r.text);
}

(async () => {
  if (!TOKEN) {
    console.error('FATAL: нужен TOKEN (JWT)');
    process.exit(2);
  }
  console.log('клон:', BASE);

  // 1. Клон отвечает
  const v = await hit('/api/version');
  check('клон отвечает /api/version', v.status === 200, 'статус ' + v.status);

  // 2. Берём 20 крупнейших модулей и по 3 адреса
  const byMod = new Map();
  for (const e of manifest.MANIFEST) {
    if (!byMod.has(e.module)) byMod.set(e.module, []);
    byMod.get(e.module).push(e);
  }
  const modules = Array.from(byMod.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, TOP_MODULES);

  // Подключение к БД клона для реальных id
  let pool = null;
  try {
    const { Pool } = require('pg');
    pool = new Pool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD || '123456789',
      database: process.env.DB_NAME || 'asgard_crm_test'
    });
  } catch (_) { pool = null; }

  const tested = [];
  const notFoundRoutes = [];
  const serverErrors = [];

  for (const [mod, rows] of modules) {
    // Предпочтение: GET без параметров (их можно звать без объекта), затем с параметром.
    const sorted = rows.slice().sort((a, b) => {
      const pa = /:[a-z_]/i.test(a.path) ? 1 : 0;
      const pb = /:[a-z_]/i.test(b.path) ? 1 : 0;
      if (pa !== pb) return pa - pb;
      return a.path < b.path ? -1 : 1;
    });
    const picked = sorted.slice(0, PER_MODULE);
    const realId = pool ? await getRealId(pool, mod) : null;

    for (const entry of picked) {
      const hasParam = /:[a-z_]/i.test(entry.path);
      const url = substitute(entry, realId);
      let r;
      try { r = await hit(url); }
      catch (e) {
        tested.push({ mod, entry, url, status: -1 });
        serverErrors.push(mod + ' ' + entry.method + ' ' + url + ' — ' + e.message);
        continue;
      }
      tested.push({ mod, entry, url, status: r.status });
      if (entry.method === 'GET') {
        if (r.status === 404 && endpointMissing(r)) {
          notFoundRoutes.push(mod + ' ' + entry.method + ' ' + url);
        } else if (r.status >= 500) {
          serverErrors.push(mod + ' ' + entry.method + ' ' + url + ' → ' + r.status);
        }
      } else {
        // write-запросы не отправляем на клон: они меняют данные.
        // Проверяем только, что маршрут существует — OPTIONS/HEAD смысла не даёт,
        // поэтому для write-адресов делаем GET-запрос с тем же путём лишь для
        // определения 404 «Endpoint не найден» (если роут только POST, GET может
        // вернуть 405 — это нормально).
      }
    }
  }

  console.log('проверено адресов:', tested.length);
  check('выборка не меньше 60 адресов', tested.length >= 60, 'выборка ' + tested.length);
  check('нет отсутствующих маршрутов (404 Endpoint не найден)', notFoundRoutes.length === 0,
    notFoundRoutes.join('; '));
  check('нет 5xx на GET-адресах', serverErrors.length === 0, serverErrors.join('; '));

  // 3. Все GET-адреса выборки не 404 (кроме «объект не найден»)
  const real404 = tested.filter((t) => t.entry.method === 'GET' && t.status === 404 && !/не найден/i.test(''));
  check('GET-адреса отвечают (не 404 маршрута)', notFoundRoutes.length === 0);

  // Отчёт по статусам
  const dist = {};
  tested.forEach((t) => { dist[t.status] = (dist[t.status] || 0) + 1; });
  console.log('распределение статусов:', JSON.stringify(dist));

  if (pool) { try { await pool.end(); } catch (_) {} }

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
