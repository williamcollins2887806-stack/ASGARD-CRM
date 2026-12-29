#!/usr/bin/env node
'use strict';
/**
 * Тест read-only прослойки ФСНБ/ФГИС ЦС (27.12.2026): fsnb_lookup и fsnb_index_get.
 *
 * База берётся из FSNB_DATA_DIR (по умолчанию локально D:\tools\smeta-mcp\data,
 * на Linux /opt/fsnb/data). Если базы нет — блок с реальными запросами
 * помечается SKIP с явным сообщением, а структурные проверки всё равно идут.
 *
 * Запуск: node tests/mimir-fsnb.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
const fsnb = require(path.join(ROOT, 'src', 'services', 'mimir-fsnb'));
const registrySrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-tools-registry.js'), 'utf8');

const DATA_DIR = process.env.FSNB_DATA_DIR || (process.platform === 'win32' ? 'D:/tools/smeta-mcp/data' : '/opt/fsnb/data');
const FSNB_DB = process.env.FSNB_DB || path.join(DATA_DIR, 'fsnb.sqlite');
const IDX_DB = process.env.FSNB_INDICES_DB || path.join(DATA_DIR, 'indices.sqlite');
const HAS_BASE = fs.existsSync(FSNB_DB) && fs.existsSync(IDX_DB);

let pass = 0; let fail = 0; let skip = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass++; }
  catch (e) { fail++; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const emptyDb = { async query() { return { rows: [] }; } };
const ADMIN = { id: 1, role: 'ADMIN' };
const J = (r) => JSON.parse(String(r));

(async () => {
  console.log('=== 1. РЕГИСТРАЦИЯ И ФЛАГИ ===');
  await check('fsnb_lookup / fsnb_index_get есть в TOOL_NAMES и DEFS', () => {
    const defs = tools.getToolDefinitions().map((d) => d.function.name);
    for (const n of ['fsnb_lookup', 'fsnb_index_get']) {
      assert.ok(tools.TOOL_NAMES.includes(n), n + ' нет в TOOL_NAMES');
      assert.ok(defs.includes(n), n + ' нет в DEFS');
    }
  });
  await check('оба read-only: не в WRITE_TOOLS, не в VOICE_SKIP_TOOLS', () => {
    const brain = require(path.join(ROOT, 'src', 'services', 'mimir-brain'));
    for (const n of ['fsnb_lookup', 'fsnb_index_get']) {
      assert.ok(!tools.WRITE_TOOLS.has(n), n + ' помечен как write');
      assert.ok(!brain.VOICE_SKIP_TOOLS.includes(n), n + ' скрыт голосом');
    }
  });
  await check('fsnb_lookup объявляет action enum из 5 действий', () => {
    const d = tools.getToolDefinitions().find((x) => x.function.name === 'fsnb_lookup');
    assert.deepStrictEqual(d.function.parameters.properties.action.enum.sort(),
      ['bases', 'composition', 'rate_get', 'resolve', 'search'].sort());
    assert.deepStrictEqual(d.function.parameters.required, ['action']);
  });
  await check('fsnb_index_get объявляет action enum meta|indices', () => {
    const d = tools.getToolDefinitions().find((x) => x.function.name === 'fsnb_index_get');
    assert.deepStrictEqual(d.function.parameters.properties.action.enum.sort(), ['indices', 'meta']);
  });
  await check('реестр знает оба инструмента с tables: []', () => {
    for (const n of ['fsnb_lookup', 'fsnb_index_get']) {
      assert.ok(new RegExp("name:\\s*'" + n + "'").test(registrySrc), n + ' нет в реестре');
    }
  });
  await check('в OBJECT_FREE_TOOLS оба (справочник, объект не нужен)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
    const m = src.match(/const OBJECT_FREE_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(m, 'OBJECT_FREE_TOOLS не найден');
    assert.ok(m[1].includes("'fsnb_lookup'") && m[1].includes("'fsnb_index_get'"), 'нет в OBJECT_FREE_TOOLS');
  });

  console.log('=== 2. ОШИБКИ БЕЗ ПАДЕНИЯ ===');
  await check('fsnb_lookup: мусорный action → NO_ARG', async () => {
    const r = await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'drop table' });
    assert.ok(/NO_ARG|не удалось/.test(String(r)), r);
  });
  await check('fsnb_lookup: пустые аргументы → отказ без крэша', async () => {
    const r = await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', {});
    assert.ok(!/TypeError|Cannot read/.test(String(r)), String(r).slice(0, 150));
    assert.ok(/не удалось|NO_ARG/.test(String(r)), String(r).slice(0, 150));
  });
  await check('fsnb_index_get: мусорный action → NO_ARG', async () => {
    const r = await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', { action: 'x' });
    assert.ok(/NO_ARG|не удалось/.test(String(r)), r);
  });
  await check('нет базы (FSNB_DATA_DIR=/nonexistent) → честный ok:false, без падения', async () => {
    const old = process.env.FSNB_DATA_DIR;
    process.env.FSNB_DATA_DIR = '/nonexistent-fsnb-dir';
    try {
      const r = await fsnb.runBridge('search', { query: 'кровля' });
      assert.strictEqual(r.ok, false);
      assert.ok(/не установлена/.test(r.error), r.error);
    } finally {
      if (old === undefined) delete process.env.FSNB_DATA_DIR; else process.env.FSNB_DATA_DIR = old;
    }
  });
  await check('runBridge: неизвестный action → ok:false', async () => {
    const r = await fsnb.runBridge('evil', {});
    assert.strictEqual(r.ok, false);
  });
  await check('runBridge: мусорные limit/типы не ломают вызов', async () => {
    if (!HAS_BASE) return;
    const r = await fsnb.runBridge('search', { query: 'кровля', limit: 'много', base_type: { x: 1 } });
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 200));
    assert.ok(r.items.length <= 20);
  });

  if (!HAS_BASE) {
    console.log('SKIP: базы ФСНБ не найдены (' + FSNB_DB + '), реальные запросы пропущены');
    skip = 1;
  } else {
    console.log('=== 3. РЕАЛЬНЫЕ ЗАПРОСЫ К ФСНБ (база найдена) ===');
    await check('search «разборка покрытий кровель» → ГЭСН/ФЕР', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'search', query: 'разборка покрытий кровель', limit: 5 }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.ok(j.items.length > 0, 'пусто');
      // Одна и та же норма есть в ГЭСН-2022 и ГЭСН-2020/ФЕР — достаточно «кровель» в названии.
      assert.ok(j.items.some((x) => /кровел/i.test(x.name)), JSON.stringify(j.items).slice(0, 200));
      assert.ok(j.items.some((x) => /ГЭСН|ФЕР/.test(x.base_type)));
    });
    await check('rate_get fer:12-01-004-04 → ФЕР-2020 с базисной расценкой', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'rate_get', work_code: 'fer:12-01-004-04' }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.strictEqual(j.base_type, 'ФЕР-2020');
      assert.ok(j.base_price && typeof j.base_price.total === 'number', 'нет base_price');
      assert.ok(j.nrs && j.nrs.nr_ref, 'нет НР/СП');
    });
    await check('rate_get без base_type и без префикса → bases_available + ambiguity', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'rate_get', work_code: '12-01-004-04' }));
      assert.strictEqual(j.ok, true);
      assert.ok(Array.isArray(j.bases_available) && j.bases_available.length > 1, JSON.stringify(j).slice(0, 200));
      assert.ok(/нескольких базах/.test(j.ambiguity || ''), j.ambiguity);
    });
    await check('rate_get несуществующий шифр → ok:false с подсказкой', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'rate_get', work_code: '99-99-999-99' }));
      assert.strictEqual(j.ok, false);
      assert.ok(/не найдена|NOT_FOUND/.test(JSON.stringify(j)), JSON.stringify(j).slice(0, 200));
    });
    await check('resolve короткого 58-3-1 → same-name в действующей редакции', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'resolve', work_code: '58-3-1' }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.strictEqual(j.resolved, true);
      assert.ok(j.matches.some((m) => m.match === 'same-name'), JSON.stringify(j.matches).slice(0, 300));
      assert.ok(j.notes.some((n) => /перенумерация/i.test(n)), JSON.stringify(j.notes));
    });
    await check('composition 12-01-004-04 → непустые ресурсы', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'composition', work_code: '12-01-004-04' }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      const total = j.labor.length + j.labor_machinists.length + j.machines.length + j.materials.length;
      assert.ok(total > 0, 'состав пуст');
      assert.ok(j.labor.length > 0, 'нет труда');
    });
    await check('bases → список баз и редакция ГЭСН-2022', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_lookup', { action: 'bases' }));
      assert.strictEqual(j.ok, true);
      assert.ok(j.bases.length >= 5);
      assert.ok(/ГЭСН-2022/.test(j.edition || ''), j.edition);
    });

    console.log('=== 4. ИНДЕКСЫ ФГИС ЦС ===');
    await check('index meta → зона 157 и актуальный период', async () => {
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', { action: 'meta' }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.ok(j.price_zones.some((z) => z.price_zone_id === 157), 'нет зоны 157');
      assert.ok(j.periods.length > 0 && j.periods[0].period_id, 'нет периодов');
      assert.ok(/Минстрой/.test(j.source), 'нет атрибуции');
      assert.ok(/4350-ИТ\/09/.test(j.legal_basis), 'нет правового основания');
    });
    await check('index_get зона 157 + актуальный период → base_price/index_value/source_url + атрибуция', async () => {
      const meta = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', { action: 'meta' }));
      const pid = meta.periods[0].period_id;
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', {
        action: 'indices', price_zone_id: 157, period_id: pid, limit: 3
      }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.ok(j.total > 0);
      assert.ok(j.items.length > 0 && j.items.length <= 3);
      const it = j.items[0];
      assert.strictEqual(typeof it.base_price, 'number');
      assert.strictEqual(typeof it.index_value, 'number');
      assert.ok(/fgiscs\.minstroyrf\.ru/.test(it.source_url || ''), it.source_url);
      assert.ok(/Минстрой/.test(j.source) && j.legal_basis, 'нет атрибуции в ответе с ценами');
    });
    await check('index_get по query «вода» → находит ресурс', async () => {
      const meta = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', { action: 'meta' }));
      const j = J(await tools.executeTool(emptyDb, ADMIN, 'fsnb_index_get', {
        action: 'indices', price_zone_id: 157, period_id: meta.periods[0].period_id, query: 'вода', limit: 5
      }));
      assert.strictEqual(j.ok, true, JSON.stringify(j).slice(0, 200));
      assert.ok(j.items.some((x) => /вод/i.test(x.resource_name || x.group_name || '')), JSON.stringify(j.items).slice(0, 300));
    });
  }

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL' + (skip ? ', 1 SKIP' : ''));
  if (fail) { console.log(bad.join('\n')); process.exit(1); }
})();
